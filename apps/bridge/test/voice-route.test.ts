import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import type { BridgeEnv } from '../src/config.ts'
import { VoiceRoute } from '../src/voice/route.ts'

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
