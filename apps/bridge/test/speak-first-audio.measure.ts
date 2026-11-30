// How soon read aloud starts: the time from the Listen tap's first `speak.request` to the first answer that carries playable
// audio, asked the way the app asks (a first ask, then again every SPEAK_POLL_MS, or SPEAK_PARTIAL_POLL_MS while pieces come
// in). Runs the real SpeakService and the real command runner against any voice command; the relay upload is a stand-in that
// answers at once, so the numbers are synthesis and waiting only. Measurement only: nothing here is a test or a gate.
//
//   bun run apps/bridge/test/speak-first-audio.measure.ts [--words N] [--ffmpeg <path>] [--ext mp3] [--serve] --cmd <voice argv...>
//   e.g. --cmd sh apps/bridge/test/fixtures/fake-tts-proportional.sh file {out} {text}
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as P from '@talos-app/protocol'
import { realClock } from '../src/clock.ts'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { SpeakService } from '../src/speak/service.ts'

const argv = process.argv.slice(2)
const sep = argv.indexOf('--cmd')
const opts = sep >= 0 ? argv.slice(0, sep) : argv
const cmd = sep >= 0 ? argv.slice(sep + 1) : []
const opt = (name: string) => {
  const i = opts.indexOf(name)
  return i >= 0 ? opts[i + 1] : undefined
}
if (cmd.length === 0) {
  console.error('usage: speak-first-audio.ts [--words N] [--ffmpeg path] [--ext mp3] [--serve] --cmd <voice argv>')
  process.exit(2)
}
const nWords = Number(opt('--words') ?? 300)

// A plain agent answer: sentences of mixed length, about nWords words.
const SENTENCES = [
  'The overnight build finished without errors and every test passed on the first try.',
  'I moved the report into your notes folder and linked it from the weekly summary.',
  'Two warnings remain in the old importer, and neither of them changes what the app shows you.',
  'Tomorrow I can look at the slow search page if you want, since it still takes a few seconds on a cold start.',
  'Nothing needs your attention today.',
]
const parts: string[] = []
for (let i = 0; parts.join(' ').split(/\s+/).length < nWords; i++) parts.push(SENTENCES[i % SENTENCES.length] as string)
const text = parts.join(' ')

const home = mkdtempSync(join(tmpdir(), 'talos-speak-measure-'))
mkdirSync(join(home, 'media'))
const env = {
  ttsCmd: cmd,
  ttsExt: opt('--ext') ?? 'mp3',
  ttsTimeoutS: 120,
  ttsServe: opts.includes('--serve'),
  ffmpeg: opt('--ffmpeg'),
} as unknown as BridgeEnv
const paths = { media: join(home, 'media') } as unknown as BridgePaths
const id = P.newId('m')
const msg = { id, thread_id: 'general', author: 'agent', kind: 'text', text, created_at: new Date().toISOString() }
const kept = new Set<string>()
const svc = new SpeakService({
  env,
  paths,
  store: { getMessage: (x: string) => (x === id ? (msg as never) : undefined) },
  media: {
    upload: async () => {
      const ref = {
        media_id: P.newId('md'),
        kind: 'audio',
        role: 'voice_reply',
        mime: 'audio/mpeg',
        name: 'a',
        size: 1,
      }
      kept.add(ref.media_id)
      return ref as never
    },
    hasKept: (m: string) => kept.has(m),
    rehydrate: async () => true,
  },
  clock: realClock,
  log: { debug() {}, info() {}, warn() {}, error() {}, security() {} } as never,
})

const partialPoll = (P as unknown as { SPEAK_PARTIAL_POLL_MS?: number }).SPEAK_PARTIAL_POLL_MS ?? P.SPEAK_POLL_MS
const t0 = performance.now()
let first = -1
let pieces = 0
/** When the app first saw each piece (ms after the tap). */
const seen: number[] = []
let fresh = true
for (;;) {
  const a = (await svc.request({ message_id: id, thread_id: 'general', fresh })) as Record<string, unknown>
  fresh = false
  const got = Array.isArray(a.parts) ? a.parts.length : a.media ? 1 : 0
  if (got > 0 && first < 0) first = performance.now() - t0
  while (seen.length < got) seen.push(performance.now() - t0)
  pieces = Math.max(pieces, got)
  if (a.state === 'ready' || a.state === 'failed') {
    const all = performance.now() - t0
    // Played back to back at about 15 characters a second (ordinary speech): the longest wait for a piece not there yet.
    const cut = await import('../src/speak/chunks.ts').catch(() => null)
    const lens =
      cut && seen.length > 1 ? cut.speakChunks(text).map((c) => Array.from(c).length) : [Array.from(text).length]
    let clock = first
    let gap = 0
    for (const [i, n] of lens.entries()) {
      const at = seen[i] ?? clock
      if (at > clock) gap = Math.max(gap, at - clock)
      clock = Math.max(clock, at) + (n / 15) * 1000
    }
    console.log(
      JSON.stringify({
        state: a.state,
        words: text.split(/\s+/).length,
        chars: Array.from(text).length,
        pieces,
        first_audio_ms: Math.round(first),
        all_audio_ms: Math.round(all),
        longest_gap_ms: Math.round(gap),
        piece_chars: lens,
        ...(a.state === 'failed' ? { message: a.message } : {}),
      }),
    )
    break
  }
  const early = (P as unknown as { SPEAK_FIRST_POLL_MS?: number }).SPEAK_FIRST_POLL_MS
  const wait =
    a.state === 'partial'
      ? partialPoll
      : early !== undefined && first < 0 && performance.now() - t0 < 15_000
        ? early
        : P.SPEAK_POLL_MS
  await new Promise((r) => setTimeout(r, wait))
}
;(svc as { stop?: () => void }).stop?.()
rmSync(home, { recursive: true, force: true })
