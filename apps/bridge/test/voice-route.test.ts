import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  test('local ignores the owner command: nothing leaves the Mac', () => {
    expect(kinds(route('local', { cmd: true, ready: true }))).toEqual(['local', 'say'])
    expect(kinds(route('local', { cmd: true, ready: false }))).toEqual(['say'])
  })
})

describe('synthesize through a route', () => {
  test('no command configured: say makes a WAV, no error', async () => {
    const r = new VoiceRoute({ env: env(), local: fakeLocal({ ready: false, engine: 'auto' }), say: okSay, mac: true })
    const res = await synthesize(env(), paths(), 'hello there', 'a1', undefined, r)
    expect(res).toMatchObject({ ok: true, ext: 'wav', mime: 'audio/wav' })
  })
})
