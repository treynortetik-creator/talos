// The client secret of an added tool, handed to Claude (src/supervisor/main-mcp-client-secret.ts, #2121). Made-up secrets only.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MCP_ADDED_WORDING, type McpAddedServerT } from '@talos-app/protocol'
import { addMcpServer, removeMcpServer } from '../../src/mcp-added/store.ts'
import { MCP_SIGN_IN_WORDS, type McpSignInQuery, mcpSignInStart } from '../../src/sdk-thread/mcp-signin.ts'
import {
  MCP_SECRETS_GIVEN_FILE,
  McpClientSecrets,
  type RunClaude,
} from '../../src/supervisor/main-mcp-client-secret.ts'

const SECRET = 'example-secret-not-real'
const NAME = 'example-client'

let dir: string
let home: string
let userHome: string
let audits: string[]
const sdkVersion = process.env.CLAUDE_AGENT_SDK_VERSION

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcpsecret-'))
  home = join(dir, 'talos')
  userHome = join(dir, 'user')
  mkdirSync(home)
  mkdirSync(userHome)
  audits = []
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  // the SDK sets it in this process
  if (sdkVersion === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION
  else process.env.CLAUDE_AGENT_SDK_VERSION = sdkVersion
})

const tool = (over: Partial<Extract<McpAddedServerT, { type: 'http' }>> = {}): McpAddedServerT => ({
  name: NAME,
  type: 'http',
  url: 'https://tools.example.test/mcp',
  headers: {},
  oauth: { client_id: 'cid', client_secret: SECRET },
  ...over,
})
const record = () => join(home, 'secrets', MCP_SECRETS_GIVEN_FILE)
const secrets = (run?: RunClaude) =>
  new McpClientSecrets({
    home: () => home,
    audit: (e, f) => audits.push(`${e} ${JSON.stringify(f ?? {})}`),
    ...(run ? { run } : {}),
  })

describe('what is run, and when', () => {
  type Call = { args: string[]; cwd: string; env: Record<string, string | undefined>; entry?: string }
  function rig(answer: { code: number; stderr: string } | (() => never) = { code: 0, stderr: '' }) {
    const calls: Call[] = []
    const s = secrets(async (_p, args, o) => {
      const f = join(o.cwd, '.mcp.json')
      calls.push({ args, ...o, ...(existsSync(f) ? { entry: readFileSync(f, 'utf8') } : {}) })
      return typeof answer === 'function' ? answer() : answer
    })
    s.launched('/example/claude', {
      HOME: userHome,
      CLAUDE_CONFIG_DIR: undefined,
      MCP_CLIENT_SECRET: 'of-another-tool',
    })
    return { s, calls }
  }

  test('the secret is in the environment only: not in an argument, a log line, the record or a file left behind', async () => {
    addMcpServer(home, tool())
    const { s, calls } = rig()
    expect(await s.give(NAME)).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.env.MCP_CLIENT_SECRET).toBe(SECRET)
    expect(calls[0]?.env.HOME).toBe(userHome)
    expect(JSON.stringify(calls[0]?.args)).not.toContain(SECRET)
    expect(audits.join()).not.toContain(SECRET)
    expect(readFileSync(record(), 'utf8')).not.toContain(SECRET)
    expect(existsSync(calls[0]?.cwd ?? '')).toBe(false)
  })

  test('nothing is run for a tool with no secret, a command tool, or one that is not Talos’s', async () => {
    addMcpServer(home, tool({ oauth: { client_id: 'cid' } }))
    addMcpServer(home, { name: 'example-cmd', type: 'stdio', command: 'npx', args: [], env: {} })
    const { s, calls } = rig()
    for (const n of [NAME, 'example-cmd', 'claude-own']) expect(await s.give(n)).toEqual({ ok: true })
    expect(calls).toEqual([])
    expect(existsSync(record())).toBe(false)
  })

  const notGiven: [string, { code: number; stderr: string } | (() => never)][] = [
    ['ends with an error', { code: 1, stderr: `quoted ${SECRET}` }],
    ['says the secret was not stored', { code: 0, stderr: 'Server added, but the client secret could not be stored.' }],
    [
      'cannot be run',
      () => {
        throw new Error(`quoted ${SECRET}`)
      },
    ],
  ]
  test.each(notGiven)('a program that %s: the sign-in is not started, and the words say why', async (_why, answer) => {
    addMcpServer(home, tool())
    const { s } = rig(answer)
    const asked: string[] = []
    const q = {
      mcpServerStatus: async () => [{ name: NAME, status: 'needs-auth' }],
      mcpAuthenticate: async (n: string) => asked.push(n),
    } as unknown as McpSignInQuery
    const r = await mcpSignInStart({ q, within: (p) => p, giveSecret: (n) => s.give(n) }, NAME)
    expect(r).toMatchObject({ ok: false, text: MCP_SIGN_IN_WORDS.secretNotGiven(NAME) })
    expect(asked).toEqual([])
    expect(JSON.stringify([r, audits])).not.toContain(SECRET)
  })

  test('a tool saved earlier with headers or a key in its address is refused with the reason, and nothing is run', async () => {
    const { s, calls } = rig()
    addMcpServer(home, tool({ name: 'a', headers: { 'X-Key': 'v' } }))
    addMcpServer(home, tool({ name: 'b', url: 'https://tools.example.test/mcp?api_key=v' }))
    expect(await s.give('a')).toEqual({ ok: false, why: MCP_ADDED_WORDING.secretHeaders })
    expect(await s.give('b')).toEqual({ ok: false, why: MCP_ADDED_WORDING.secretAddress })
    expect(calls).toEqual([])
  })

  test('only a tool that was given a secret and is gone is cleared, once; the entry goes in a file, not an argument', async () => {
    addMcpServer(home, tool())
    addMcpServer(home, tool({ name: 'example-stays' }))
    const { s, calls } = rig()
    await s.give(NAME)
    await s.give('example-stays')
    calls.length = 0
    await s.sweep()
    expect(calls).toEqual([])
    removeMcpServer(home, NAME)
    await s.sweep()
    await s.sweep()
    expect(calls.map((c) => c.args)).toEqual([['mcp', 'remove', '--scope', 'project', '--', NAME]])
    expect(JSON.parse(calls[0]?.entry ?? '')).toEqual({
      mcpServers: { [NAME]: { type: 'http', url: 'https://tools.example.test/mcp' } },
    })
    expect(calls[0]?.env.MCP_CLIENT_SECRET).toBeUndefined()
    expect(JSON.parse(readFileSync(record(), 'utf8'))).toMatchObject([{ name: 'example-stays' }])
  })

  test('the same name added again at another address, or without a secret, has its old secret cleared', async () => {
    for (const next of [tool({ url: 'https://other.example.test/mcp' }), tool({ oauth: { client_id: 'cid' } })]) {
      addMcpServer(home, tool())
      const { s, calls } = rig()
      await s.give(NAME)
      removeMcpServer(home, NAME)
      addMcpServer(home, next)
      await s.sweep()
      expect(calls.at(-1)?.args[1]).toBe('remove')
      removeMcpServer(home, NAME)
    }
  })

  // the tool is there without its secret when a sign-in to that name starts
  const without: [string, () => void][] = [
    ['added again with a client id only', () => addMcpServer(home, tool({ oauth: { client_id: 'cid' } }))],
    [
      'added again at another address',
      () => addMcpServer(home, tool({ url: 'https://other.example.test/mcp', oauth: undefined })),
    ],
    ['gone from Talos’s list (Claude has one of that name from elsewhere)', () => {}],
  ]
  describe.each(without)('a tool given a secret, then %s', (_how, add) => {
    const signInStart = (s: McpClientSecrets) => {
      const asked: string[] = []
      const q = {
        mcpServerStatus: async () => [{ name: NAME, status: 'needs-auth' }],
        mcpAuthenticate: async (n: string) => {
          asked.push(n)
          return { requiresUserAction: true, authUrl: 'https://signin.example.test/authorize' }
        },
      } as unknown as McpSignInQuery
      return mcpSignInStart({ q, within: (p) => p, giveSecret: (n) => s.give(n) }, NAME).then((r) => ({ r, asked }))
    }
    const given = async () => {
      addMcpServer(home, tool())
      await rig().s.give(NAME)
      removeMcpServer(home, NAME)
      add()
    }

    test('is cleared before the sign-in starts, and never after it', async () => {
      await given()
      const { s, calls } = rig()
      expect(await signInStart(s)).toMatchObject({ r: { ok: true }, asked: [NAME] })
      expect(calls.map((c) => c.args[1])).toEqual(['remove'])
      expect(JSON.parse(calls[0]?.entry ?? '').mcpServers[NAME].url).toBe('https://tools.example.test/mcp')
      expect(existsSync(record())).toBe(false)
      await s.sweep()
      expect(calls).toHaveLength(1)
    })

    test('does not start a sign-in while the clear fails, says why, and tries again', async () => {
      await given()
      const bad = rig({ code: 1, stderr: `quoted ${SECRET}` })
      const { r, asked } = await signInStart(bad.s)
      expect(r).toMatchObject({ ok: false, text: MCP_SIGN_IN_WORDS.secretNotCleared(NAME) })
      expect(asked).toEqual([])
      expect(JSON.stringify([r, audits])).not.toContain(SECRET)
      expect(JSON.parse(readFileSync(record(), 'utf8'))).toMatchObject([{ name: NAME }])
      expect(await signInStart(rig().s)).toMatchObject({ r: { ok: true }, asked: [NAME] })
    })
  })

  test('while Talos’s list or the record cannot be read, a tool that may have an old secret is not signed in to', async () => {
    addMcpServer(home, tool())
    const { s, calls } = rig()
    await s.give(NAME)
    calls.length = 0
    const refused = { ok: false, why: MCP_SIGN_IN_WORDS.secretNotCleared(NAME) }
    writeFileSync(join(home, 'mcp-added.json'), '{ broken')
    expect(await s.give(NAME)).toEqual(refused)
    // one Talos never gave a secret is not held up
    expect(await s.give('claude-own')).toEqual({ ok: true })
    rmSync(join(home, 'mcp-added.json'))
    addMcpServer(home, tool({ oauth: { client_id: 'cid' } }))
    writeFileSync(record(), '{ broken')
    expect(await s.give(NAME)).toEqual(refused)
    expect(await s.give('claude-own')).toEqual({ ok: true })
    expect(calls).toEqual([])
    expect(readFileSync(record(), 'utf8')).toBe('{ broken')
  })

  test('a clear that fails is tried again, also by the next run of Talos', async () => {
    addMcpServer(home, tool())
    await rig().s.give(NAME)
    removeMcpServer(home, NAME)
    const bad = rig({ code: 1, stderr: '' })
    await bad.s.sweep()
    expect(bad.calls).toHaveLength(1)
    const next = rig()
    await next.s.sweep()
    expect(next.calls).toHaveLength(1)
    expect(readdirSync(join(home, 'secrets'))).toEqual([])
  })

  const owners: [string, unknown][] = [
    ['for every folder', { mcpServers: { [NAME]: { url: 'https://tools.example.test/mcp' } } }],
    ['switched off', { mcpServers: { [NAME]: { url: 'https://tools.example.test/mcp', disabled: true } } }],
  ]
  test.each(owners)('a tool the owner’s own Claude also has (%s) keeps its sign-in', async (_how, file) => {
    writeFileSync(join(userHome, '.claude.json'), JSON.stringify(file))
    addMcpServer(home, tool())
    const { s, calls } = rig()
    await s.give(NAME)
    removeMcpServer(home, NAME)
    await s.sweep()
    expect(calls.map((c) => c.args[1])).toEqual(['add-json'])
    expect(existsSync(record())).toBe(false)
  })

  test('while Claude’s setup, Talos’s list or the record cannot be read, nothing is cleared or forgotten', async () => {
    addMcpServer(home, tool())
    const { s, calls } = rig()
    await s.give(NAME)
    const kept = readFileSync(record(), 'utf8')
    writeFileSync(join(home, 'mcp-added.json'), '{ broken')
    await s.sweep()
    rmSync(join(home, 'mcp-added.json'))
    writeFileSync(join(userHome, '.claude.json'), '{ broken')
    await s.sweep()
    expect(readFileSync(record(), 'utf8')).toBe(kept)
    writeFileSync(record(), '{ broken')
    await s.sweep()
    addMcpServer(home, tool())
    expect(await s.give(NAME)).toMatchObject({ ok: false })
    expect(readFileSync(record(), 'utf8')).toBe('{ broken')
    expect(calls).toHaveLength(1)
  })
})
