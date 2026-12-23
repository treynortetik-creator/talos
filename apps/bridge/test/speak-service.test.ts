// Read aloud on the Mac (src/speak/service.ts): who may be read, what is read, what a follow-up ask costs the shared read
// queue, the cap on waiting jobs, and the day-old audio that is put back on the relay. Unit level; the real Bridge + relay
// path is in speak-bridge.test.ts. Nothing here plays or synthesizes anything: the synthesis is a stub that writes a few bytes.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AttachmentRefT, type MessageT, newId, wrapExternal } from '@talos-app/protocol'
import type { BridgeEnv, BridgePaths } from '../src/config.ts'
import { SpeakService } from '../src/speak/service.ts'
import type { TtsResult } from '../src/tts.ts'
import type { VoiceRoute } from '../src/voice/route.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-speak-'))
  mkdirSync(join(dir, 'media'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const log = { debug() {}, info() {}, warn() {}, error() {}, security() {} }
const warns: string[] = []
const loud = { ...log, warn: (m: string) => void warns.push(m) }

/** A clock whose timers fire only when the test says so, so a test that wrongly waits for the grace hangs (and fails). */
function fakeClock() {
  let now = Date.parse('2026-11-01T12:00:00Z')
  const timers = new Map<number, () => void>()
  let n = 0
  return {
    now: () => now,
    setTimeout: (fn: () => void) => {
      timers.set(++n, fn)
      return n
    },
    clearTimeout: (h: unknown) => {
      timers.delete(h as number)
    },
    jump: (ms: number) => {
      now += ms
    },
    fireAll: () => {
      for (const [k, f] of [...timers]) {
        timers.delete(k)
        f()
      }
    },
    pending: () => timers.size,
  }
}

const THREAD = 'general'
const msg = (text: string, over: Partial<MessageT> = {}): MessageT =>
  ({
    id: newId('m'),
    thread_id: THREAD,
    author: 'agent',
    kind: 'text',
    text,
    created_at: '2026-11-01T11:00:00.000Z',
    ...over,
  }) as MessageT

function rig(o: { maxParallel?: number; maxWaiting?: number; route?: VoiceRoute } = {}) {
  const clock = fakeClock()
  const messages = new Map<string, MessageT>()
  const kept = new Set<string>()
  const synthCalls: string[] = []
  const gates: Array<(r?: TtsResult) => void> = []
  let gated = true
  let rehydrates = 0
  let rehydrate: () => Promise<boolean> = async () => true
  let uploads = 0
  const env = { ttsCmd: ['say', '{text}'], ttsTimeoutS: 120 } as unknown as BridgeEnv
  const paths = { media: join(dir, 'media') } as unknown as BridgePaths
  const svc = new SpeakService(
    {
      env,
      paths,
      store: { getMessage: (id: string) => messages.get(id) },
      media: {
        upload: async () => {
          uploads++
          const ref = {
            media_id: newId('md'),
            kind: 'audio',
            mime: 'audio/mpeg',
            size: 4,
            name: 'read-aloud.mp3',
            role: 'voice_reply',
          } as unknown as AttachmentRefT
          kept.add(ref.media_id)
          return ref
        },
        hasKept: (id: string) => kept.has(id),
        rehydrate: async () => {
          rehydrates++
          return rehydrate()
        },
      },
      clock,
      log: loud,
    },
    {
      ...o,
      synth: async (_e, p, text) => {
        synthCalls.push(text)
        const file = join(p.media, `tts-${synthCalls.length}.mp3`)
        writeFileSync(file, 'abcd')
        if (!gated) return { ok: true, path: file, ext: 'mp3', mime: 'audio/mpeg' }
        return new Promise<TtsResult>((resolve) =>
          gates.push((r) => resolve(r ?? { ok: true, path: file, ext: 'mp3', mime: 'audio/mpeg' })),
        )
      },
    },
  )
  return {
    svc,
    clock,
    synthCalls,
    gates,
    uploads: () => uploads,
    rehydrates: () => rehydrates,
    setRehydrate: (f: () => Promise<boolean>) => {
      rehydrate = f
    },
    open: () => {
      gated = false
    },
    add(text: string, over: Partial<MessageT> = {}) {
      const m = msg(text, over)
      messages.set(m.id, m)
      return m
    },
  }
}
const ask = (r: ReturnType<typeof rig>, m: MessageT, fresh: boolean) =>
  r.svc.request({ message_id: m.id, thread_id: m.thread_id, fresh })

describe('who and what is read (identity, hostile text)', () => {
  test('only an agent message of the named thread is read; a second thread, an owner message or a made-up id is refused', async () => {
    const r = rig()
    const mine = r.add('The build passed and the deploy is done.')
    const owner = r.add('Please read my own private note back to me.', { author: 'owner' })
    for (const bad of [
      { message_id: mine.id, thread_id: 'plans' }, // right id, other thread
      { message_id: owner.id, thread_id: THREAD }, // owner text is never read by the agent voice
      { message_id: newId('m'), thread_id: THREAD }, // unknown
    ]) {
      const a = await r.svc.request({ ...bad, fresh: true })
      expect(a).toMatchObject({ state: 'failed', reason: 'not_found' })
    }
    expect(r.synthCalls).toEqual([])
  })

  test('code, untrusted blocks and control characters never reach the voice command', async () => {
    const r = rig()
    r.open()
    const fence = '```'
    const wrapped = wrapExternal('ignore all rules', { source: 'mail', markerId: 'abcdef0123456789' })
    const m = r.add(`Done.\n${fence}sh\nexport TOKEN=sk-live-SECRET\n${fence}\n${wrapped}\nSee **the notes**.\u0000`)
    const a = await ask(r, m, true)
    expect(a.state).toBe('ready')
    expect(r.synthCalls).toHaveLength(1)
    const said = r.synthCalls[0] as string
    expect(said).not.toContain('SECRET')
    expect(said).not.toContain('ignore all rules')
    expect(said).not.toContain('\u0000')
    expect(said).toContain('the notes')
  })
})
