// What writeWake keeps beside the wake (worker/files.ts): a record of the capped wakes it wrote, for the up-front gap and cap
// check when the reader keeps no state; and what that check counts (wakeCapTimes). The wake itself never waits on that record,
// and no wake carries a counter. Temp folders only.
import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type WakeFileT, WORKER_FILES } from '@talos-app/protocol'
import {
  readControl,
  readWake,
  workerDir,
  writeCommand,
  writeControl,
  writeStop,
  writeWake,
} from '../src/worker/files.ts'
import { takeWake } from '../src/worker-lifecycle/workers-file.ts'

const dirs: string[] = []
const home = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-wake-written-'))
  dirs.push(d)
  // a supervisor that reads `control`: the bridge writes a tap there (writeControl); the old-supervisor cases use bareHome
  writeFileSync(
    join(d, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, reads_control: true },
      threads: {},
    }),
  )
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(join(d, 'workers', 'trip'), 0o700)
    } catch {}
    rmSync(d, { recursive: true, force: true })
  }
})
const AT = '2026-11-13T12:00:00.000Z'
const wake = (action: WakeFileT['action'] = 'restart', at = AT): WakeFileT => ({
  v: 1,
  thread_id: 'trip',
  message_ids: action === 'pointer' ? ['m_01JBF3V7Q8K2M4N6P8R0S2T401'] : [],
  at,
  reason: action === 'pointer' ? 'message' : 'control',
  action,
})

describe('which file a wake goes to (BSUP-5)', () => {
  const has = (h: string, f: string) => existsSync(join(workerDir(h, 'trip'), f))
  it('a control goes to `control`, never `wake`; a pointer to `wake`, never `control`', () => {
    for (const a of ['park', 'resume', 'restart', 'fresh'] as const) {
      const h = home()
      writeControl(h, wake(a))
      expect(has(h, WORKER_FILES.control), a).toBe(true)
      expect(has(h, WORKER_FILES.wake), a).toBe(false)
      expect(statSync(join(workerDir(h, 'trip'), WORKER_FILES.control)).mode & 0o777).toBe(0o600)
    }
    const h = home()
    writeWake(h, wake('pointer'))
    expect(has(h, WORKER_FILES.wake)).toBe(true)
    expect(has(h, WORKER_FILES.control)).toBe(false)
  })
  it('each refuses the other kind, and a pointer leaves a waiting control as it was', () => {
    const h = home()
    expect(() => writeWake(h, wake('restart'))).toThrow()
    expect(() => writeControl(h, wake('pointer'))).toThrow()
    writeControl(h, wake('restart'))
    const before = readFileSync(join(workerDir(h, 'trip'), WORKER_FILES.control), 'utf8')
    writeWake(h, wake('pointer'))
    expect(readFileSync(join(workerDir(h, 'trip'), WORKER_FILES.control), 'utf8')).toBe(before)
  })
  it('a newer control replaces an older one (the last tap wins)', () => {
    const h = home()
    writeControl(h, wake('restart'))
    writeControl(h, wake('park', '2026-11-13T12:00:05.000Z'))
    expect(readControl(h, 'trip')?.action).toBe('park')
  })
})

describe('where a control goes depends on what the supervisor says it reads (workers.json reads_control)', () => {
  const bare = () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-wake-bare-'))
    dirs.push(d)
    return d
  }
  const flagFile = (h: string, text: string) => writeFileSync(join(h, 'workers.json'), text)
  const sup = (extra: Record<string, unknown>) =>
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true, ...extra },
      threads: {},
    })
  it('(m2) flag present: the control goes to `control` and a pointer does not replace it', () => {
    const h = bare()
    flagFile(h, sup({ reads_control: true }))
    writeControl(h, wake('restart'))
    writeWake(h, wake('pointer'))
    expect(readControl(h, 'trip')?.action).toBe('restart')
    expect(readWake(h, 'trip')?.action).toBe('pointer')
  })
})

describe('a slash command and a Stop have files of their own, which no other writer replaces (#1821)', () => {
  const bareHome = () => {
    const h = home()
    rmSync(join(h, 'workers.json'))
    return h
  }
  const command = (text = '/compact', at = AT): WakeFileT => ({ ...wake('command', at), text, by: 'owner' })
  for (const [name, make] of [
    ['a supervisor that reads `control`', () => home()],
    ['the Mac app, which never says so', () => bareHome()],
  ] as const)
    it(`${name}: every control and a message written after them leave both as they were, and each is taken once`, () => {
      const h = make()
      expect(writeCommand(h, command())).toBe(true)
      writeStop(h, command('owner-stop T1'))
      for (const a of ['park', 'resume', 'restart', 'fresh', 'rewind'] as const)
        writeControl(h, {
          ...wake(a),
          ...(a === 'rewind'
            ? { control_id: '01JZZZZZZZZZZZZZZZZZZZZZZZ', message_ids: ['m_01JZZZZZZZZZZZZZZZZZZZZZZZ'] }
            : {}),
        })
      writeWake(h, wake('pointer'))
      expect(takeWake(h, 'trip')?.text).toBe('owner-stop T1')
      expect(takeWake(h, 'trip')?.text).toBe('/compact')
      expect(takeWake(h, 'trip')?.action).not.toBe('command')
    })
  it('a second command is refused while one waits, and taken once that is read; no temp file or second name stays', () => {
    const h = bareHome()
    expect(writeCommand(h, command('/compact'))).toBe(true)
    expect(writeCommand(h, command('/model'))).toBe(false)
    expect(readdirSync(workerDir(h, 'trip'))).toEqual([WORKER_FILES.command])
    const st = statSync(join(workerDir(h, 'trip'), WORKER_FILES.command))
    expect([st.nlink, st.mode & 0o777]).toEqual([1, 0o600])
    expect(takeWake(h, 'trip')?.text).toBe('/compact')
    expect(writeCommand(h, command('/model'))).toBe(true)
  })
})
