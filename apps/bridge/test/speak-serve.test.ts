// The voice command kept running between read-aloud pieces (src/speak/tts-serve.ts, TALOS_APP_TTS_SERVE=1), with a real child
// process (test/fixtures/fake-tts-serve.ts): one start for many pieces; a piece the model refuses, a hung process, a crash
// mid-piece, a line that is not the answer, or a command that never says ready each make that piece run the plain way (and
// a hung or confused process is stopped); a busy process sends the next piece the plain way; stop() ends the process group
// and an in-flight piece then starts nothing. Without the setting nothing is kept running.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { serveArgv, TtsServer } from '../src/speak/tts-serve.ts'
import { synthesize } from '../src/tts.ts'

const FIXTURE = join(import.meta.dir, 'fixtures', 'fake-tts-serve.ts')
let dir: string
let logDir: string
const servers: TtsServer[] = []
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-tts-serve-'))
  logDir = join(dir, 'log')
  mkdirSync(logDir)
  mkdirSync(join(dir, 'media'))
})
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
  rmSync(dir, { recursive: true, force: true })
})

const log = { warn() {}, info() {} }
const env = (serve: boolean, timeoutS = 20) =>
  ({
    ttsCmd: [process.execPath, FIXTURE, 'file', '{out}', '{text}', logDir],
    ttsExt: 'mp3',
    ttsTimeoutS: timeoutS,
    ttsServe: serve,
    ffmpeg: undefined,
  }) as unknown as BridgeEnv
const paths = () => ({ media: join(dir, 'media') }) as unknown as BridgePaths
const starts = () => readdirSync(logDir).filter((f) => f.startsWith('start-'))
const serveStarts = () => starts().filter((f) => readFileSync(join(logDir, f), 'utf8') === 'serve')
const pidOf = (f: string) => Number(f.slice('start-'.length))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
/** Waits (at most about 2 s) for `pid` to be gone. */
const gone = async (pid: number) => {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20))
  return !alive(pid)
}
const body = (r: Awaited<ReturnType<typeof synthesize>>) =>
  r.ok ? readFileSync(r.path, 'utf8') : `failed: ${r.reason}`
const server = (e: BridgeEnv, readyMs?: number) => {
  const s = new TtsServer(e, log, Date.now, readyMs)
  servers.push(s)
  return s
}

describe('kept warm', () => {
  test('the serve argv drops the placeholder arguments and adds --serve', () => {
    expect(serveArgv(['/x/tts.sh', 'file', '{out}', '{text}'])).toEqual(['/x/tts.sh', 'file', '--serve'])
    expect(serveArgv(['py', 'x.py', '{out}', '{text}', 'v'])).toEqual(['py', 'x.py', 'v', '--serve'])
  })

  test('three pieces, one process start; the files are the warm process’s', async () => {
    const e = env(true)
    const s = server(e)
    for (const [i, t] of ['One.', 'Two.', 'Three.'].entries()) {
      const r = await synthesize(e, paths(), t, `p${i}`, s)
      expect(r.ok).toBe(true)
      if (r.ok) expect(readFileSync(r.path, 'utf8')).toBe(`WARM:${t}`)
    }
    expect(starts()).toHaveLength(1)
    expect(readFileSync(join(logDir, 'served'), 'utf8')).toBe('One.\nTwo.\nThree.\n')
  })

  test('a piece the model refuses runs the plain way; the process stays and serves the next', async () => {
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'FAIL this one', 'p1', s))).toBe('ONCE:FAIL this one')
    expect(body(await synthesize(e, paths(), 'Fine.', 'p2', s))).toBe('WARM:Fine.')
    expect(serveStarts()).toHaveLength(1)
  })

  test('a hung process: at the limit it is stopped and the piece runs the plain way', async () => {
    const e = env(true, 1)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'Warm up.', 'p0', s))).toBe('WARM:Warm up.')
    const pid = pidOf(serveStarts()[0] as string)
    expect(body(await synthesize(e, paths(), 'HANG here.', 'p1', s))).toBe('ONCE:HANG here.')
    expect(await gone(pid)).toBe(true)
  })

  test('a crash mid-piece: the piece runs the plain way, and the next piece starts a new process', async () => {
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'CRASH now.', 'p1', s))).toBe('ONCE:CRASH now.')
    expect(body(await synthesize(e, paths(), 'After.', 'p2', s))).toBe('WARM:After.')
    expect(serveStarts()).toHaveLength(2)
  })

  test('a crash during a piece stops the warm command’s child as well', async () => {
    writeFileSync(join(logDir, 'spawn-child'), '')
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'Warm up.', 'p0', s))).toBe('WARM:Warm up.')
    const child = Number(readFileSync(join(logDir, 'child-pid'), 'utf8'))
    expect(alive(child)).toBe(true)
    try {
      expect(body(await synthesize(e, paths(), 'CRASH now.', 'p1', s))).toBe('ONCE:CRASH now.')
      expect(await gone(child)).toBe(true)
    } finally {
      // Reap the fixture even when the assertion above fails.
      if (alive(child)) process.kill(child, 'SIGKILL')
    }
  })

  test('a line that is not the answer to this piece: the process is stopped and the piece runs the plain way', async () => {
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'CHATTY one.', 'p1', s))).toBe('ONCE:CHATTY one.')
    expect(await gone(pidOf(serveStarts()[0] as string))).toBe(true)
  })

  test('an answer for another request id is a fault too: the process is stopped and the piece runs the plain way', async () => {
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'WRONGID one.', 'p1', s))).toBe('ONCE:WRONGID one.')
    expect(await gone(pidOf(serveStarts()[0] as string))).toBe(true)
  })

  test('a stray line after an answer is not taken as the next piece’s answer', async () => {
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'LATE one.', 'p1', s))).toBe('WARM:LATE one.')
    await new Promise((r) => setTimeout(r, t(200))) // the stray `ok r-stale` has come in
    expect(body(await synthesize(e, paths(), 'Next.', 'p2', s))).toBe('WARM:Next.')
    expect(serveStarts()).toHaveLength(1)
  })

  test('a command that never says ready: the piece runs the plain way (one run of its own)', async () => {
    writeFileSync(join(logDir, 'no-ready'), '')
    const e = env(true)
    const s = server(e, 300)
    const r = await synthesize(e, paths(), 'Hello.', 'p1', s)
    expect(r.ok).toBe(true)
    if (r.ok) expect(readFileSync(r.path, 'utf8')).toBe('ONCE:Hello.')
  })

  test('while busy with one piece, another goes the plain way (no waiting behind it)', async () => {
    const e = env(true)
    const s = server(e)
    const [a, b] = await Promise.all([
      synthesize(e, paths(), 'First.', 'p1', s),
      synthesize(e, paths(), 'Second.', 'p2', s),
    ])
    const bodies = [a, b].map((r) => (r.ok ? readFileSync(r.path, 'utf8') : ''))
    expect(bodies.sort()).toEqual(['ONCE:Second.', 'WARM:First.'])
  })

  test('stop() ends the process and nothing starts after it', async () => {
    const e = env(true)
    const s = server(e)
    expect((await synthesize(e, paths(), 'Hi.', 'p1', s)).ok).toBe(true)
    const pid = Number((starts().find(() => true) as string).slice('start-'.length))
    s.stop()
    for (let i = 0; i < 100; i++) {
      try {
        process.kill(pid, 0)
      } catch {
        break
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(() => process.kill(pid, 0)).toThrow()
    expect(s.usable()).toBe(false)
  })

  test('stop() ends the whole process group (a wrapper’s own model process too)', async () => {
    writeFileSync(join(logDir, 'spawn-child'), '')
    const e = env(true)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'Hi.', 'p1', s))).toBe('WARM:Hi.')
    const child = Number(readFileSync(join(logDir, 'child-pid'), 'utf8'))
    expect(alive(child)).toBe(true)
    s.stop()
    expect(await gone(child)).toBe(true)
  })

  test('a piece in flight when the bridge stops: it ends there, and no plain run starts after the stop', async () => {
    const e = env(true)
    const s = server(e)
    const pending = synthesize(e, paths(), 'HANG while stopping.', 'p1', s)
    await new Promise((r) => setTimeout(r, t(300))) // the piece is in flight
    s.stop()
    const r = await pending
    expect(r.ok).toBe(false)
    expect(starts().filter((f) => readFileSync(join(logDir, f), 'utf8') === 'once')).toHaveLength(0)
  })

  test('flag:TALOS_APP_TTS_SERVE off: nothing is kept running, one run per piece', async () => {
    const e = env(false)
    const s = server(e)
    for (const t of ['A.', 'B.']) expect((await synthesize(e, paths(), t, t, s)).ok).toBe(true)
    expect(existsSync(join(logDir, 'served'))).toBe(false)
    expect(starts()).toHaveLength(2)
  })
})
