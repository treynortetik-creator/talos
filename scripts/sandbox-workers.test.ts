// Runs with TALOS_SANDBOX_E2E=1, like scripts/sandbox.test.ts; it takes a few minutes on a slow machine.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { processGroup } from '../apps/bridge/src/proc-identity.ts'
import { files, readJson, socketOf } from '../e2e/sandbox/state.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { ownTmuxSocket } from '../packages/testkit/src/tmux-owned.ts'

const script = fileURLToPath(new URL('../e2e/sandbox.ts', import.meta.url))
const have = (tool: string) =>
  spawnSync(tool, [tool === 'tmux' ? '-V' : '--version'], { encoding: 'utf8' }).status === 0
// Linux only: this is the cross-platform supervisor's thread sessions (the Mac's are the Swift app's, tested there)
const canRun = process.platform === 'linux' && process.env.TALOS_SANDBOX_E2E === '1' && have('tmux') && have('bun')

// A short base (the Talos home holds the hub's unix socket, and those paths have a length limit): the one the caller names
// (TALOS_SANDBOX_BASE), else a fresh folder.
const given = process.env.TALOS_SANDBOX_BASE
if (given) mkdirSync(given, { recursive: true })
const base = given ? realpathSync(given) : realpathSync(mkdtempSync('/tmp/tsbw-'))
const env = { ...process.env, TALOS_SANDBOX_BASE: base }

// biome-ignore lint/suspicious/noExplicitAny: the command's JSON answers and the logs, read field by field in the assertions
type Json = Record<string, any>
type Out = { code: number | null; json: Json; err: string }
const sandbox = (...args: string[]): Out => {
  const r = spawnSync(
    'node',
    ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', script, ...args],
    { encoding: 'utf8', env, timeout: 400_000 },
  )
  let json: Json = {}
  try {
    json = JSON.parse(r.stdout)
  } catch {
    // a usage error prints no JSON
  }
  return { code: r.status, json, err: r.stderr }
}
const ids: string[] = []

afterAll(() => {
  for (const id of ids) {
    const d = sandbox('down', id)
    if (d.code !== 0 || d.json.leftovers?.length) console.error(`sandbox down ${id}: ${JSON.stringify(d.json)}`)
  }
  if (!given) rmSync(base, { recursive: true, force: true })
}, scaled(120_000))

// skip: Only Linux hosts run thread sessions under this supervisor. Requires the opt-in sandbox.
describe.skipIf(!canRun)('the Linux supervisor’s thread sessions, end to end in a sandbox (Linux only)', () => {
  let id = ''
  let root = ''
  let home = ''
  const drive = (action: string, ...args: string[]) => sandbox('drive', id, action, ...args)
  const log = (): Json[] => {
    try {
      return readFileSync(files(root).fakeClaudeLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Json)
    } catch {
      return []
    }
  }
  const workers = () => readJson<Json>(join(home, 'workers.json'))
  beforeAll(async () => {
    const up = sandbox('up', '--fake-claude')
    id = up.json.id ?? ''
    if (id) ownTmuxSocket(socketOf(id)) // ended even if this run is killed before `down`
    if (id) ids.push(id)
    expect(up.code, `${JSON.stringify(up.json)} ${up.err.slice(-2000)}`).toBe(0)
    root = up.json.root
    home = up.json.home

    await vi.waitFor(
      () => {
        expect(workers()?.supervisor?.subthreads_supported).toBe(true)
        expect(readJson<Json>(join(home, 'supervisor-status.json'))?.phase).toBe('running')
      },
      { timeout: scaled(90_000), interval: 250 },
    )
  }, scaled(400_000))

  const PARENT = 'proj_lab'
  const SUB = 'bug_lab'
  const subEntry = () => workers()?.threads?.[SUB] as Json | undefined
  const subStarts = () => log().filter((l) => l.event === 'worker_start' && l.thread === SUB)

  it(
    'only the dedicated child answers, and it resumes with narrower permissions when the parent changes',
    async () => {
      const proj = join(root, 'userhome', 'proj')
      mkdirSync(proj, { recursive: true })
      // the bridge takes a dedicated thread's folder only when it is there (the owner picks one); the supervisor makes it again
      // when it has gone since, inside the parent's
      const bug = join(proj, 'bug')
      mkdirSync(bug)
      expect(drive('thread-create', '--name', 'Proj lab').json).toMatchObject({ ok: true, applied: true })
      expect(drive('thread-create', '--name', 'Bug lab').json).toMatchObject({ ok: true, applied: true })
      expect(drive('thread-session', '--thread', PARENT, '--cwd', proj).json).toMatchObject({ ok: true, applied: true })
      expect(drive('thread-dedicated', '--thread', PARENT).json).toMatchObject({ ok: true, applied: true })
      const sub = drive('thread-session', '--thread', SUB, '--parent', PARENT, '--cwd', bug)
      expect(sub.json, JSON.stringify(sub.json)).toMatchObject({ ok: true, applied: true })
      const ded = drive('thread-dedicated', '--thread', SUB)
      expect(ded.json, JSON.stringify(ded.json)).toMatchObject({ ok: true, applied: true })
      rmSync(bug, { recursive: true })

      const r = drive('send', '--thread', SUB, '--text', 'hello sub', '--timeout_s', '240')

      expect(r.code, JSON.stringify(r.json)).toBe(0)
      expect(r.json.reply).toMatchObject({ author: 'agent', thread_id: SUB, text: 'ack: hello sub' })
      const start = subStarts().at(-1)
      expect(start?.cwd).toBe(realpathSync(bug))

      const pane = subEntry()?.pane_pid
      expect(pane).toBeGreaterThan(1)
      expect(pane).not.toBe(readJson<Json>(files(root).fakeClaude)?.pid)
      expect(start?.pid).toBe(pane)
      expect(processGroup(readJson<Json>(join(home, 'workers', SUB, 'ready'))?.pid)).toBe(pane)
      await vi.waitFor(
        () => {
          const replies = log().filter((l) => l.event === 'worker_reply' && l.thread === SUB)
          expect(replies).toMatchObject([{ pid: pane, text: 'ack: hello sub' }])
        },
        { timeout: scaled(30_000) },
      )
      expect(log().filter((l) => l.thread === SUB && l.pid !== pane)).toEqual([])

      const before = subStarts().length
      expect(drive('thread-session', '--thread', PARENT, '--mcp_allow', '["alpha"]').json).toMatchObject({
        ok: true,
        applied: true,
      })

      await vi.waitFor(
        () => {
          expect(subStarts().length).toBeGreaterThan(before)
          expect(subEntry()?.launched?.mcp_allow).toEqual(['alpha'])
        },
        { timeout: scaled(180_000), interval: 250 },
      )
      expect(subStarts().at(-1)?.mcp_config).toBe(join(home, 'workers', SUB, 'mcp', 'mcp.json'))
      // the same conversation, resumed: only the list changed
      expect(subStarts().at(-1)?.resume).toBe(true)

      // A hand edit can leave the child running without a parent. It must lose access.
      const path = join(home, 'config.json')
      const cfg = JSON.parse(readFileSync(path, 'utf8')) as { threads: Json[] }
      const p = cfg.threads.find((t) => t.id === PARENT)
      if (!p) throw new Error('no parent thread in config.json')
      p.archived = true
      writeFileSync(`${path}.tmp`, JSON.stringify(cfg, null, 2))
      renameSync(`${path}.tmp`, path)

      await vi.waitFor(() => expect(subEntry()?.state).toBe('parked'), { timeout: scaled(180_000), interval: 250 })
    },
    scaled(700_000),
  )
})
