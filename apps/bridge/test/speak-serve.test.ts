// The voice command kept running between read-aloud pieces (src/speak/tts-serve.ts, TALOS_APP_TTS_SERVE=1), with a real child
// process (test/fixtures/fake-tts-serve.ts): one start for many pieces; a piece the model refuses, a hung process, a crash
// mid-piece, a line that is not the answer, or a command that never says ready each make that piece run the plain way (and
// a hung or confused process is stopped); a busy process sends the next piece the plain way; stop() ends the process group
// and an in-flight piece then starts nothing. Without the setting nothing is kept running.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { TtsServer } from '../src/speak/tts-serve.ts'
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
  test('a hung process: at the limit it is stopped and the piece runs the plain way', async () => {
    const e = env(true, 1)
    const s = server(e)
    expect(body(await synthesize(e, paths(), 'Warm up.', 'p0', s))).toBe('WARM:Warm up.')
    const pid = pidOf(serveStarts()[0] as string)
    expect(body(await synthesize(e, paths(), 'HANG here.', 'p1', s))).toBe('ONCE:HANG here.')
    expect(await gone(pid)).toBe(true)
  })
  test('flag:TALOS_APP_TTS_SERVE off: nothing is kept running, one run per piece', async () => {
    const e = env(false)
    const s = server(e)
    for (const t of ['A.', 'B.']) expect((await synthesize(e, paths(), t, t, s)).ok).toBe(true)
    expect([starts().length, serveStarts().length]).toEqual([2, 0])
  })
})
