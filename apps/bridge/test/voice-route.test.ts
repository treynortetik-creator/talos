// Which voice reads aloud (src/voice/route.ts) and what happens when it fails (src/tts.ts, synthesize with a route): the
// owner's explicit engine beats auto, the macOS `say` voice is the last step on a Mac so read-aloud never errors, a failing or
// slow local voice falls back, and a change of engine stops the warm workers.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { synthesize } from '../src/tts.ts'
import { VoiceRoute } from '../src/voice/route.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-route-'))
  mkdirSync(join(dir, 'media'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const paths = () => ({ media: join(dir, 'media') }) as unknown as BridgePaths
const sh = (name: string, body: string) => {
  const f = join(dir, name)
  writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return f
}
const env = (cmd?: string[]) =>
  ({ ttsCmd: cmd, ttsExt: 'mp3', ttsTimeoutS: 5, ttsServe: false, ffmpeg: undefined }) as unknown as BridgeEnv
const fakeLocal = (o: { ready: boolean; engine: 'auto' | 'local' | 'openai'; cmd?: string[]; timeoutS?: number }) => ({
  ready: () => o.ready,
  prefs: () => ({ engine: o.engine, voice: 'af_heart' }),
  rendererCmd: () => o.cmd,
  timeoutS: o.timeoutS ?? 5,
})
const okSay = async (_t: string, out: string) => {
  writeFileSync(out, 'RIFFsay')
  return { ok: true as const }
}
const kinds = (r: VoiceRoute) => r.steps().map((s) => s.kind)

describe('engine resolution: an explicit choice beats auto', () => {
  const route = (engine: 'auto' | 'local' | 'openai', o: { cmd?: boolean; ready: boolean; mac?: boolean }) =>
    new VoiceRoute({
      env: env(o.cmd ? ['/bin/owner-voice', '{out}', '{text}'] : undefined),
      local: fakeLocal({ ready: o.ready, engine, cmd: ['/py', '/render.py'] }),
      say: okSay,
      mac: o.mac ?? true,
    })
  test('auto with the owner command: the command first, local and say behind it', () => {
    expect(kinds(route('auto', { cmd: true, ready: true }))).toEqual(['command', 'local', 'say'])
  })
  test('auto with no command: local when downloaded, else say', () => {
    expect(kinds(route('auto', { ready: true }))).toEqual(['local', 'say'])
    expect(kinds(route('auto', { ready: false }))).toEqual(['say'])
  })
  test('local ignores the owner command: nothing leaves the Mac', () => {
    expect(kinds(route('local', { cmd: true, ready: true }))).toEqual(['local', 'say'])
    expect(kinds(route('local', { cmd: true, ready: false }))).toEqual(['say'])
  })
  test('openai uses the command only (say behind it)', () => {
    expect(kinds(route('openai', { cmd: true, ready: true }))).toEqual(['command', 'say'])
  })
  test('not a Mac: no say step, and no command means nothing to try', () => {
    expect(kinds(route('auto', { ready: false, mac: false }))).toEqual([])
    expect(route('auto', { ready: false, mac: false }).available()).toBe(false)
    expect(route('auto', { ready: false }).available()).toBe(true)
  })
})

describe('synthesize through a route', () => {
  test('no command configured: say makes a WAV, no error', async () => {
    const r = new VoiceRoute({ env: env(), local: fakeLocal({ ready: false, engine: 'auto' }), say: okSay, mac: true })
    const res = await synthesize(env(), paths(), 'hello there', 'a1', undefined, r)
    expect(res).toMatchObject({ ok: true, ext: 'wav', mime: 'audio/wav' })
  })
  test('the owner command fails: say is used', async () => {
    const bad = sh('bad.sh', 'exit 3')
    const e = env([bad, '{out}', '{text}'])
    const r = new VoiceRoute({ env: e, local: fakeLocal({ ready: false, engine: 'auto' }), say: okSay, mac: true })
    const res = await synthesize(e, paths(), 'hello there', 'a2', undefined, r)
    expect(res).toMatchObject({ ok: true, ext: 'wav' })
  })
  test('the local renderer hangs past its limit: say is used, and the wait was the local limit, not the long one', async () => {
    const slow = sh('slow.sh', 'sleep 30')
    const e = env()
    const r = new VoiceRoute({
      env: e,
      local: fakeLocal({ ready: true, engine: 'local', cmd: [slow], timeoutS: 1 }),
      say: okSay,
      mac: true,
    })
    const t0 = Date.now()
    const res = await synthesize(e, paths(), 'hello there', 'a3', undefined, r)
    expect(res).toMatchObject({ ok: true, ext: 'wav' })
    expect(Date.now() - t0).toBeLessThan(t(5000))
  })
  test('the local renderer works: its file is used and say is never called', async () => {
    const good = sh('good.sh', 'printf RIFFlocal > "$1"') // argv: {out} is the first argument after the command
    let said = 0
    const e = env()
    const r = new VoiceRoute({
      env: e,
      local: fakeLocal({ ready: true, engine: 'local', cmd: [good, '{out}', '{text}'] }),
      say: async (t, o) => {
        said++
        return okSay(t, o)
      },
      mac: true,
    })
    const res = await synthesize(e, paths(), 'hello there', 'a4', undefined, r)
    expect(res).toMatchObject({ ok: true, ext: 'wav' })
    expect(said).toBe(0)
  })
  test('every step fails: a plain reason, no throw', async () => {
    const e = env()
    const r = new VoiceRoute({
      env: e,
      local: fakeLocal({ ready: false, engine: 'auto' }),
      say: async () => ({ ok: false as const, reason: 'say failed' }),
      mac: true,
    })
    const res = await synthesize(e, paths(), 'hello there', 'a5', undefined, r)
    expect(res.ok).toBe(false)
    expect(existsSync(join(dir, 'media', 'tts-a5.wav'))).toBe(false)
  })
  test('without a route nothing changed: no command is still "no TTS command configured"', async () => {
    const res = await synthesize(env(), paths(), 'hello there', 'a6')
    expect(res).toEqual({ ok: false, reason: 'no TTS command configured' })
  })
})

describe("the macOS voice honours the step's own time limit", () => {
  test("say gets the step's timeoutS in milliseconds, so a sample can answer inside the app's wait", async () => {
    let got: number | undefined
    const e = env()
    const r = new VoiceRoute({
      env: e,
      local: fakeLocal({ ready: false, engine: 'auto' }),
      say: async (_t, out, ms) => {
        got = ms
        writeFileSync(out, 'RIFFsay')
        return { ok: true as const }
      },
      mac: true,
    })
    const only = {
      steps: () => [{ kind: 'say' as const, ext: 'wav', timeoutS: 7 }],
      say: (t: string, o: string, ms?: number) => r.say(t, o, ms),
    }
    const res = await synthesize(e, paths(), 'hello there', 'a7', undefined, only)
    expect(res.ok).toBe(true)
    expect(got).toBe(7000)
  })
})

describe('a change of engine or voice stops the warm workers', () => {
  test('stopWarm runs on notifyChanged', () => {
    let stopped = 0
    const r = new VoiceRoute({
      env: env(),
      local: fakeLocal({ ready: false, engine: 'auto' }),
      say: okSay,
      mac: true,
      onWarmStop: () => stopped++,
    })
    r.changed()
    expect(stopped).toBe(1)
  })
})

test('the UK voice asks Kokoro for UK English phonemization', async () => {
  const { readFileSync } = await import('node:fs')
  const { VOICE_LOCAL_VOICES } = await import('@talos-app/protocol')
  const uk = VOICE_LOCAL_VOICES.find((v) => v.label.includes('(UK)'))!
  const renderer = join(import.meta.dir, '../../../kit/scripts/voice/kokoro_tts.py')
  writeFileSync(
    join(dir, 'kokoro_onnx.py'),
    [
      'class Kokoro:',
      '    def __init__(self, *args): pass',
      '    def create(self, text, voice, speed, lang): return voice + ":" + lang, 24000',
    ].join('\n'),
  )
  writeFileSync(join(dir, 'soundfile.py'), 'def write(path, data, rate): open(path, "w").write(data)\n')
  const e = env()
  const local = {
    ...fakeLocal({ ready: true, engine: 'local', cmd: ['/usr/bin/env', `PYTHONPATH=${dir}`, 'python3', renderer] }),
    prefs: () => ({ engine: 'local' as const, voice: uk.id }),
  }
  const route = new VoiceRoute({ env: e, local, mac: true, say: okSay })
  const result = await synthesize(e, paths(), 'Read the schedule.', 'locale', undefined, route)
  expect(result.ok).toBe(true)
  if (result.ok) expect(readFileSync(result.path, 'utf8')).toBe('bm_george:en-gb')
})
