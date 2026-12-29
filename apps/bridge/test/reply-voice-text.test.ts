import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { createLogger } from '../src/log.ts'
import type { TtsResult } from '../src/tts.ts'
import { advanceSteps, fixture, type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000)) // the slow-TTS cases step a fake clock and wait for sockets

let h: Harness
afterEach(async () => h?.stop())
const ttsOk = {
  TALOS_APP_TTS_CMD: JSON.stringify([fixture('fake-tts.sh'), 'file', '{out}', '{text}']),
  TALOS_APP_TTS_EXT: 'mp3',
}

async function delivered(body: string) {
  const f = await h.relay.expectFrame('reply', (r) => r.message.text === body, { direction: 'from_bridge' })
  return f.message
}

describe('reply with voice_text', () => {
  const tenFiles = () => {
    const dir = tempHome('talos-ten-files-')
    return Array.from({ length: 10 }, (_, i) => {
      const p = join(dir, `f${i}.txt`)
      writeFileSync(p, `file ${i}`)
      return p
    })
  }

  test('ten files plus voice_text: text and files arrive, and the audio follows as its own message', async () => {
    h = await startHarness({ env: ttsOk })
    const res = await h.bridge.callTool('reply', {
      thread_id: 'general',
      text: 'full text',
      voice_text: 'short spoken',
      files: tenFiles(),
    })
    expect(res.isError).toBeFalsy()
    const m = await delivered('full text')
    expect(m.attachments).toHaveLength(10)
    expect(m.attachments.some((a) => a.role === 'voice_reply')).toBe(false)
    const follow = await h.relay.expectFrame(
      'reply',
      (r) => r.message.attachments.some((a) => a.role === 'voice_reply'),
      {
        direction: 'from_bridge',
      },
    )
    expect(follow.message.reply_to).toBe(m.id)
    expect(follow.message.attachments).toHaveLength(1)
  })
})

// A TTS command that hangs must not hold the text: the text goes out alone and the audio follows as one message.
describe('reply with voice_text and a slow TTS command', () => {
  /** A synthesis the test finishes by hand, one call at a time. */
  function gated() {
    const waiting: Array<(r: TtsResult) => void> = []
    const dir = tempHome('talos-late-tts-')
    const path = join(dir, 'late.mp3')
    writeFileSync(path, 'LATE-AUDIO')
    return {
      synth: () => new Promise<TtsResult>((resolve) => waiting.push(resolve)),
      started: () => waiting.length,
      audio: (): TtsResult => ({ ok: true, path, mime: 'audio/mpeg', ext: 'mp3' }),
      finish: (r: TtsResult) => waiting.shift()?.(r),
    }
  }
  const start = async (g: ReturnType<typeof gated>, speak: Record<string, unknown> = {}) => {
    const clock = fakeClock(new Date().toISOString())
    const lines: string[] = []
    h = await startHarness({
      clock,
      env: ttsOk,
      bridge: { logger: createLogger(null, 'info', (l) => lines.push(l)), speak: { synth: g.synth, ...speak } },
    })
    return { clock, lines }
  }
  const voiceFrames = () =>
    h.relay.frames.filter(
      (r) =>
        r.direction === 'from_bridge' &&
        r.frame.type === 'reply' &&
        r.frame.message.attachments.some((a) => a.role === 'voice_reply'),
    )
  const call = () => h.bridge.callTool('reply', { thread_id: 'general', text: 'full text', voice_text: 'short spoken' })

  /** An owner message; the fake clock steps past the inbound settle wait so it reaches the agent. */
  const ownerSays = async (clock: { advance(ms: number): void }, body: string, notes: number) => {
    await h.app.sendMessage('general', body)
    await waitFor(
      () => h.relay.frames.some((r) => r.direction === 'to_bridge' && JSON.stringify(r.raw).includes(body)),
      5000,
      'the message to reach the bridge',
    )
    await advanceSteps(clock, 3000, 1000, h.bridge.client)
    await h.waitNotes(notes)
  }
  const unanswered = () => Object.keys(JSON.parse(h.bridge.ctx.store.kvGet('unanswered_v1') ?? '{}'))

  test('late audio for answer A leaves a newer message B, sent before the audio finished, still unanswered', async () => {
    const g = gated()
    const { clock } = await start(g)
    await ownerSays(clock, 'question A', 1)
    const idA = h.notes[0]?.meta.message_id as string
    const p = call()
    await waitFor(() => g.started() === 1, 5000, 'the synthesis to start')
    await advanceSteps(clock, 20_000, 20_000, h.bridge.client)
    await p
    expect(unanswered()).not.toContain(idA) // the text answer settled A
    await ownerSays(clock, 'question B', 2)
    const idB = h.notes[1]?.meta.message_id as string
    expect(unanswered()).toEqual([idB])
    g.finish(g.audio())
    await waitFor(() => voiceFrames().length === 1, 5000, 'the audio follow-up')
    expect(unanswered()).toEqual([idB])
  })
})
