// A Claude Code settings file that is really a pipe or a device (#2304): `~/.claude/settings.json` linked to /dev/zero kept the
// planner of every thread start reading for ever. Each case plans in a child process that is killed when it does not come back.
import { afterAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'talos-settings-')))
afterAll(() => {
  // the child's sealed kit release is read-only, and a killed child leaves it behind
  const open = (d: string) => {
    chmodSync(d, 0o700)
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(join(d, e.name))
  }
  open(base)
  rmSync(base, { recursive: true, force: true })
})
type Out = {
  started?: true
  deny?: string[]
  refused?: string
  memory?: { autoMemoryEnabled: boolean } | null
  model?: string | null
  ms: number
  file: string
  audit: Array<[string, Record<string, string> | undefined]>
}
function run(kind: string, where: string, reader?: string): Out {
  const r = spawnSync(
    process.execPath,
    [join(import.meta.dir, 'settings-not-plain-child.ts'), kind, where, ...(reader ? [reader] : [])],
    { env: { ...process.env, TMPDIR: base }, encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' },
  )
  if (r.signal) throw new Error(`${where} as ${kind}: no answer in 8 seconds (the read never ended)`)
  if (r.status !== 0) throw new Error(r.stderr)
  return JSON.parse(r.stdout.trim().split('\n').at(-1) as string) as Out
}

describe('a settings file that is a pipe or a device', () => {
  for (const kind of ['zero', 'pipe'])
    it(
      `~/.claude/settings.json (${kind}): the start is refused within a second, naming the file and the fix`,
      () => {
        const r = run(kind, '.claude/settings.json')
        expect(r.refused).toBe(
          `${r.file} is a pipe or a device, not a plain file, so this session's limits can't be read from it: replace it with a plain file or remove it, then start this thread again`,
        )
        expect(r.ms).toBeLessThan(t(1000))
        expect(r.audit).toContainEqual(['worker_start_refused', { thread: 'trip', why: 'settings_not_plain' }])
      },
      t(15_000),
    )
  it(
    'the installed guards file: refused within a second, never started without the guards',
    () => {
      const r = run('pipe', '.talos/guards/settings.json')
      expect(r.refused).toContain('guards')
      expect(r.started).toBeUndefined()
      expect(r.ms).toBeLessThan(t(1000))
    },
    t(15_000),
  )
  it(
    'the readers answer on their own too, as if there were no file',
    () => {
      for (const kind of ['zero', 'pipe']) {
        expect(run(kind, '.claude/settings.json', 'memory').memory).toMatchObject({ autoMemoryEnabled: true })
        expect(run(kind, '.claude/settings.json', 'model').model).toBeNull()
      }
    },
    t(40_000),
  )
})

describe('what a start did with every other file there, it still does', () => {
  it(
    'the agent folder’s deny rules still reach the session, from a large file as well',
    () => {
      for (const kind of ['link', 'large'])
        expect(run(kind, 'agent/.claude/settings.json').deny).toContain('Read(~/secret/**)')
    },
    t(20_000),
  )
})
