// Process identity (src/proc-identity.ts): the start-time token every kill and takeover check compares. On Linux it must come
// from /proc, never from ps: WSL's ps prints a start time that drifts, and a drifting one made a live owner look recycled.
import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { processGroup, processStartTime } from '../src/proc-identity.ts'

const linux = process.platform === 'linux'
const realPath = process.env.PATH
const dirs: string[] = []
afterEach(() => {
  process.env.PATH = realPath
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('processStartTime', () => {
  test('the ps start time used by join is stable across caller time zones', () => {
    // Each zone runs in its own child: changing TZ in this process would change Bun's zone for the rest of the file.
    const src = join(import.meta.dir, '..', 'src', 'proc-identity.ts')
    const at = (tz: string) => {
      const r = Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `import { joinLockStartTime } from ${JSON.stringify(src)}; console.log(joinLockStartTime(${process.pid}, 'darwin'))`,
        ],
        { env: { ...process.env, TZ: tz }, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(r.exitCode, r.stderr.toString()).toBe(0)
      return r.stdout.toString().trim()
    }
    const start = at('UTC0')
    expect(start).toMatch(/^utc:\d+$/)
    expect(at('Etc/GMT+5')).toBe(start)
  })
  test('a live process keeps one token; another process has another; a gone one has none', () => {
    const me = processStartTime(process.pid)
    expect(me).not.toBeNull()
    for (let i = 0; i < 50; i++) expect(processStartTime(process.pid)).toBe(me)
    const child = Bun.spawn(['sleep', '5'])
    try {
      // macOS's lstart has one-second steps: a child started in the same second shows the same text
      if (linux) expect(processStartTime(child.pid)).not.toBe(me)
      expect(processGroup(process.pid)).toBeGreaterThan(0)
    } finally {
      child.kill('SIGKILL')
    }
    expect(processStartTime(2_000_000_000)).toBeNull()
  })
})
