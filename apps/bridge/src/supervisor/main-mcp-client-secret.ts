// The client secret the owner typed for an added tool, handed to Claude. Claude Code reads one only from its own credential store (the
// Keychain on a Mac), never from the servers a session is given, so without this a sign-in ends in `invalid_client`. Talos does not open
// that store: Claude's own `claude mcp add-json --client-secret` writes it and `claude mcp remove` clears it, both run by the program and
// with the environment Main runs on, so it is the store Main reads. They run in an empty folder of their own with `--scope project`: the
// server entry lands in a `.mcp.json` there, which goes with the folder, and Claude's own setup is not changed.
// The secret is in the child's environment, never in an argument, a log line or an answer. The arguments hold the tool's name, address and
// client id; an address that may hold a key is refused first (clientSecretBlock).
// `secrets/mcp-secrets-given.json` (a folder no session may read or write) remembers which tools were given one (name and address, no
// secret), so it is cleared once the tool is removed, also when that happened while Main was off. Clearing it takes the tool's sign-in
// too (Claude's command does both), so a leftover is always cleared BEFORE a new sign-in to that name starts, never after one.
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientSecretBlock, MCP_ADDED_MAX, McpAddedName } from '@talos-app/protocol'
import { z } from 'zod'
import { ensureDir, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { claudeSetupHas } from '../mcp-added/import.ts'
import { type AddedList, readAddedMcp } from '../mcp-added/store.ts'
import { MCP_SIGN_IN_WORDS } from '../sdk-thread/mcp-signin.ts'
import { readSmallFile } from '../small-file.ts'

export const MCP_SECRETS_GIVEN_FILE = 'mcp-secrets-given.json'
/** Inside the 8 s one step of a sign-in may take (MCP_SIGN_IN_CALL_MS). */
const RUN_MS = 7_000

export type RunClaude = (
  program: string,
  args: string[],
  o: { cwd: string; env: Record<string, string | undefined> },
) => Promise<{ code: number; stderr: string }>

const realRun: RunClaude = (program, args, o) =>
  new Promise((resolve) => {
    const child = execFile(
      program,
      args,
      { ...o, timeout: RUN_MS, killSignal: 'SIGKILL', maxBuffer: 65_536, encoding: 'utf8' },
      (err, _out, stderr) => resolve({ code: err ? 1 : 0, stderr }),
    )
    child.stdin?.end() // it must never wait for someone to type
  })

const Given = z.array(z.object({ name: McpAddedName, url: z.string().max(4000) })).max(MCP_ADDED_MAX * 4)
type Tool = { name: string; url: string }
type SecretGiven = { ok: true } | { ok: false; why: string }

export class McpClientSecrets {
  private program: string | undefined
  private env: Record<string, string | undefined> = {}
  /** One command at a time: a clear never overlaps the giving of the same tool's next secret. */
  private last: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly d: {
      home: () => string
      audit: (event: string, fields?: Record<string, string>) => void
      run?: RunClaude
    },
  ) {}

  launched(program: string | undefined, env: Record<string, string | undefined>) {
    this.program = program
    this.env = { ...env }
  }

  /**
   * Before a sign-in: the tool's typed secret goes into Claude's store. A tool with none has any leftover of an earlier tool of its name
   * cleared first: left for `sweep`, that clear would take the new sign-in with it.
   */
  give(name: string): Promise<SecretGiven> {
    return this.queued(async (): Promise<SecretGiven> => {
      const failed: SecretGiven = { ok: false, why: MCP_SIGN_IN_WORDS.secretNotGiven(name) }
      const list = readAddedMcp(this.d.home())
      const s = list.servers.find((x) => x.name === name)
      if (s?.type !== 'http' || !s.oauth?.client_secret) return this.clearLeftovers(name, list)
      const why = clientSecretBlock(s)
      if (why) return { ok: false, why }
      const given = this.given()
      if (!given) return failed
      // written down first: a crash in between leaves a tool to clear, never a secret nobody remembers
      if (!given.some((g) => g.name === name && g.url === s.url)) this.save([...given, { name, url: s.url }])
      const def = { type: 'http', url: s.url, oauth: { clientId: s.oauth.client_id } }
      const done = await this.claude(
        ['add-json', '--scope', 'project', '--client-secret', '--', name, JSON.stringify(def)],
        {
          env: { MCP_CLIENT_SECRET: s.oauth.client_secret },
        },
      )
      if (!done) this.d.audit('mcp_client_secret_not_given', { server: name })
      return done ? { ok: true } : failed
    }).catch((): SecretGiven => ({ ok: false, why: MCP_SIGN_IN_WORDS.secretNotGiven(name) }))
  }

  /** A tool with no secret: whatever its name was given before goes now, or the sign-in is not started. */
  private async clearLeftovers(name: string, list: AddedList): Promise<SecretGiven> {
    const refused: SecretGiven = { ok: false, why: MCP_SIGN_IN_WORDS.secretNotCleared(name) }
    const given = this.given()
    // nobody can say whether a tool of Talos's own list has a leftover; Claude's own servers are not held up by it
    if (!given) return list.servers.some((s) => s.name === name && s.type === 'http') ? refused : { ok: true }
    const old = given.filter((g) => g.name === name)
    // an unreadable list may still hold the tool with its secret: nothing is cleared on a guess
    if (old.length > 0 && list.unreadable) return refused
    for (const g of old) if (!(await this.forget(g).catch(() => false))) return refused
    return { ok: true }
  }

  /** Clears one tool's secret, then its line in the record. False: not cleared, and still remembered. */
  private async forget(g: Tool): Promise<boolean> {
    if (!(await this.clear(g))) return false
    this.save((this.given() ?? []).filter((x) => x.name !== g.name || x.url !== g.url))
    return true
  }

  /** Clears the secret of each tool that was given one and is no longer in the list with one. A clear that fails is tried again next time. */
  sweep(): Promise<void> {
    return this.queued(async () => {
      const given = this.given()
      if (!given || given.length === 0) return
      const list = readAddedMcp(this.d.home())
      if (list.unreadable) return
      const wanted = (g: Tool) =>
        list.servers.some((s) => s.type === 'http' && s.name === g.name && s.url === g.url && s.oauth?.client_secret)
      for (const g of given) if (!wanted(g)) await this.forget(g)
    }).catch(() => this.d.audit('mcp_client_secret_clear_failed'))
  }

  private async clear(g: Tool): Promise<boolean> {
    if (!this.program || !this.env.HOME) return false
    // the owner's own Claude has the same tool and signs in to it from the same entry: that one is theirs, and stays
    const theirs = claudeSetupHas({ env: this.env, userHome: this.env.HOME }, g)
    if (theirs === undefined) return false
    if (theirs) return true
    const entry = { mcpServers: { [g.name]: { type: 'http', url: g.url } } }
    const done = await this.claude(['remove', '--scope', 'project', '--', g.name], { entry })
    this.d.audit(done ? 'mcp_client_secret_cleared' : 'mcp_client_secret_clear_failed', { server: g.name })
    return done
  }

  /** One `claude mcp` command in a folder of its own. Nothing it prints is kept: it can name the address. */
  private async claude(args: string[], o: { env?: Record<string, string>; entry?: object }): Promise<boolean> {
    if (!this.program) return false
    const cwd = mkdtempSync(join(tmpdir(), 'talos-mcp-'))
    try {
      if (o.entry) writeFileSync(join(cwd, '.mcp.json'), JSON.stringify(o.entry), { mode: 0o600 })
      const env = { ...this.env, MCP_CLIENT_SECRET: undefined, ...o.env }
      const r = await (this.d.run ?? realRun)(this.program, ['mcp', ...args], { cwd, env })
      // it ends with 0 even when the store refused the secret, and says so only on stderr
      return r.code === 0 && !/secret|be stored/i.test(r.stderr)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const next = this.last.then(work)
    this.last = next.catch(() => undefined)
    return next
  }

  private file = () => join(this.d.home(), 'secrets', MCP_SECRETS_GIVEN_FILE)

  /** null: the file is there and cannot be read, so it is not written over. */
  private given(): Tool[] | null {
    const raw = readSmallFile(this.file(), 1024 * 1024)
    if (raw.kind === 'absent') return []
    if (raw.kind !== 'data') return null
    try {
      return Given.parse(JSON.parse(raw.text))
    } catch {
      return null
    }
  }

  private save(tools: Tool[]) {
    if (tools.length === 0) removeFile(this.file())
    else {
      ensureDir(join(this.d.home(), 'secrets'))
      writeJsonAtomic(this.file(), tools, 0o600)
    }
  }
}
