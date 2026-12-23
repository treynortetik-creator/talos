// A Listen on another message must not wait for one the owner has stopped (src/speak/service.ts, issue 1307). The app stops
// asking about a message that was stopped; once it has been silent for two of the asks it was due to make, that message's running
// pieces give their places to the new tap and are made again after it. A message still asked about at that pace is never cut.
// The first tests run on a hand-driven clock with a stand-in voice; the last ones run real commands.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AttachmentRefT, type MessageT, newId, SPEAK_PARTIAL_POLL_MS } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { SpeakService } from '../src/speak/service.ts'
import type { TtsCancel, TtsResult } from '../src/tts.ts'
import { mp3 } from './fixtures/mp3.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-speak-stop-'))
  mkdirSync(join(dir, 'media'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const LONG = Array.from({ length: 30 }, (_, i) => `Point ${i + 1} of the long report covers the overnight tests.`).join(
  ' ',
)
const SHORT = 'Read this short one now.'
const drain = () => new Promise((r) => setTimeout(r, 15))
const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }

function handClock() {
  let now = Date.parse('2026-12-09T12:00:00Z')
  let n = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      timers.set(++n, { at: now + ms, fn })
      return n
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].fn()
        await drain()
      }
      now = end
      await drain()
    },
  }
}

function deps(env: Record<string, unknown>, clock: unknown) {
  const messages = new Map<string, MessageT>()
  const d = {
    env: { ttsCmd: ['voice', '{out}', '{text}'], ttsTimeoutS: 60, ttsExt: 'mp3', ...env } as unknown as BridgeEnv,
    paths: { media: join(dir, 'media') } as unknown as BridgePaths,
    store: { getMessage: (id: string) => messages.get(id) },
    media: {
      upload: async (path: string) =>
        ({
          media_id: newId('md'),
          kind: 'audio',
          mime: 'audio/mpeg',
          size: readFileSync(path).length,
          name: 'read-aloud.mp3',
          role: 'voice_reply',
        }) as unknown as AttachmentRefT,
      hasKept: () => true,
      rehydrate: async () => true,
    },
    clock,
    log,
  } as unknown as ConstructorParameters<typeof SpeakService>[0]
  const add = (text: string) => {
    const m = {
      id: newId('m'),
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text,
      created_at: '2026-12-09T11:00:00.000Z',
    } as MessageT
    messages.set(m.id, m)
    return m
  }
  return { d, add }
}

type Call = { text: string; done: () => void; cut: boolean; ended: boolean }
/** A stand-in voice: every call runs until the test ends it, or until the service cancels it. */
function rig(o: { maxParallel?: number; ext?: string; warm?: (text: string) => boolean } = {}) {
  const clock = handClock()
  const { d, add } = deps({ ttsExt: o.ext ?? 'mp3' }, clock)
  const calls: Call[] = []
  const synth = (
    _e: unknown,
    p: BridgePaths,
    text: string,
    id: string,
    _w?: unknown,
    _r?: unknown,
    _f?: unknown,
    cancel?: TtsCancel,
  ): Promise<TtsResult> =>
    new Promise((resolve) => {
      const call: Call = {
        text,
        cut: false,
        ended: false,
        done: () => {
          if (call.ended) return
          call.ended = true
          const path = join(p.media, `tts-${id}.mp3`)
          writeFileSync(path, mp3(`[${text}]`))
          resolve({ ok: true, path, ext: 'mp3', mime: 'audio/mpeg' })
        },
      }
      calls.push(call)
      if (cancel && o.warm?.(text)) cancel.warm = true
      cancel?.signal.addEventListener('abort', () => {
        if (call.ended) return
        call.cut = true
        call.ended = true
        resolve({ ok: false, reason: 'stopped' })
      })
    })
  const svc = new SpeakService(d, { synth, ...(o.maxParallel ? { maxParallel: o.maxParallel } : {}) })
  const running = () => calls.filter((c) => !c.ended)
  return {
    clock,
    calls,
    svc,
    add,
    running,
    ask: (m: MessageT, fresh = false) => svc.request({ message_id: m.id, thread_id: m.thread_id, fresh }),
    /** Ends every call until none is left. */
    async finish() {
      for (let i = 0; i < 60; i++) {
        for (const c of running()) c.done()
        await drain()
        if (running().length === 0) return
      }
    },
  }
}
type Rig = ReturnType<typeof rig>

/** A long message whose first piece is out, with two more being made: both places taken. */
async function playing(r: Rig, m: MessageT) {
  const first = r.ask(m, true)
  await drain()
  r.calls[0]?.done()
  expect((await first).state).toBe('partial')
  await drain()
  expect(r.running()).toHaveLength(2)
}

describe('a Listen after a Stop does not wait for the stopped message', () => {
  test('the stopped message gives its place up; the new one starts with no running piece having ended', async () => {
    const r = rig()
    const [a, b] = [r.add(LONG), r.add(SHORT)]
    await playing(r, a)
    await r.clock.advance(5000) // stopped: the app asks no more about it
    const got = r.ask(b, true)
    await drain()
    expect(r.running().map((c) => c.text)).toContain(SHORT)
    expect(r.calls.filter((c) => c.cut)).toHaveLength(1) // one place was needed, one piece was cut
    r.running()
      .find((c) => c.text === SHORT)
      ?.done()
    expect((await got).state).toBe('ready')
  })
})

describe('what is never cut', () => {
  test('a message still being asked about keeps its places, however long the new one waits', async () => {
    const r = rig()
    const [a, b] = [r.add(LONG), r.add(SHORT)]
    await playing(r, a)
    void r.ask(b, true)
    for (let i = 0; i < 12; i++) {
      await r.clock.advance(SPEAK_PARTIAL_POLL_MS)
      await r.ask(a)
      await r.ask(b)
    }
    expect(r.calls.some((c) => c.cut)).toBe(false)
    r.running()[0]?.done()
    await drain()
    expect(r.running().map((c) => c.text)).toContain(SHORT) // a tap still goes before the next piece
  })
})
