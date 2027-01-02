import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { FrameOf, HandsfreeRequest, MessageT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { alwaysAllowedNow } from '../src/always-allow.ts'
import type { BridgeContext } from '../src/context.ts'
import type { LiveEvent } from '../src/handsfree/realtime.ts'
import { Handsfree } from '../src/handsfree/service.ts'
import { noteOwnerDevice } from '../src/inbound-messages.ts'
import { withTrip } from './dedicated-trip.ts'
import { startHarness, tempHome } from './helpers.ts'

/** A real bridge for SDK Main with hands-free on it, where every stored message reads as spoken. Its stop ends both. */
export async function voiceHarness() {
  const h = await startHarness()
  const { ctx } = h.bridge
  ctx.env.mainSdk = true
  ctx.handsfree = new Handsfree(ctx)
  ctx.store.getMessage = (() => ({ via: 'voice' })) as never
  const stop = h.stop.bind(h)
  h.stop = async () => {
    ctx.env.mainSdk = false
    await stop()
  }
  return { h, ctx }
}

export function fakeCall() {
  const clock = fakeClock()
  const kv = new Map<string, string>()
  const sent: string[] = []
  const hungUp: number[] = []
  const messages: MessageT[] = []
  const cards = new Map<string, { state: string; created_at?: string }>([['c_1', { state: 'pending' }]])
  const state = { busy: false }
  const always_allow = [{ kind: 'email', destination: null }]
  const socket = { send: (s: string) => sent.push(s), close: () => {} } as unknown as WebSocket
  const ctx = {
    clock,
    env: {},
    log: console,
    mod: { liveState: () => state, turnStarts: () => 0 },
    paths: { home: '/nowhere' },
    config: {
      thread: (id: string) => ({ id, name: 'Trip' }),
      config: { threads: [], default_thread: 'general', timezone: 'UTC', always_allow },
      refresh() {},
    },
    ledger: {
      get: (id: string) => cards.get(id),
      list: (state: string) =>
        [...cards].filter(([, c]) => c.state === state).map(([id, c]) => ({ id, thread_id: 'general', ...c })),
    },
    seen: { unansweredIds: () => new Set() },
    store: {
      db: new Database(':memory:'),
      kvSet: (k: string, v: string) => kv.set(k, v),
      kvGet: (k: string) => kv.get(k),
      kvKeys: (prefix: string) => [...kv.keys()].filter((k) => k.startsWith(prefix)),
      kvDelete: (k: string) => kv.delete(k),
      page: () => ({ messages }),
      getMessage: () => undefined,
    },
  } as unknown as BridgeContext
  const voice = new Handsfree(
    ctx,
    { pass: async () => ({ pass: 'ek_trial' }), connect: () => socket, hangup: () => hungUp.push(1) },
    () => 'mac-only',
  )
  let session_id: string | undefined
  const ask = async (f: HandsfreeRequest, device_id = 'device') => {
    const r = await voice.request({
      ...f,
      device_id,
      thread_id: f.thread_id ?? 'general',
      session_id: f.action === 'start' && device_id !== 'device' ? undefined : session_id,
    } as FrameOf<'handsfree'>)
    return r
  }
  const event = (data: LiveEvent) => socket.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)
  /** Words the voice service wrote down. */
  const words = (transcript: string) =>
    event({ type: 'conversation.item.input_audio_transcription.completed', transcript })
  const start = async () => {
    session_id = undefined
    await ask({ action: 'set', enabled: true })
    const r = await ask({ action: 'start' })
    session_id = r.session_id
    await ask({ action: 'joined', call_id: 'rtc_fake' })
    event({ type: 'session.updated' })
    return r
  }
  const advance = (ms: number) => {
    for (let t = 0; t < ms; t += 20000) {
      void ask({ action: 'next' })
      clock.advance(Math.min(ms - t, 20000))
    }
  }
  const spoken = () => {
    const frame = {
      thread_id: 'general',
      device_id: 'device',
      type: 'message',
      client_msg_id: 'm_question',
      handsfree: session_id,
    } as FrameOf<'message'>
    noteOwnerDevice(ctx, { frame, owner: { ok: true } } as Parameters<typeof noteOwnerDevice>[1])
    voice.asked(frame)
    messages.push({ thread_id: 'general', id: frame.client_msg_id, author: 'owner' } as MessageT)
    event({ type: 'response.output_item.done', item: { type: 'function_call', name: 'ask_agent', call_id: 'request' } })
  }
  const reply = (text = 'Two lemons.', kind = 'text') => {
    if (kind === 'text') event({ type: 'output_audio_buffer.stopped' })
    const first = !messages.some((m) => m.id === 'm_answer')
    const id = `m_${kind !== 'text' ? kind : first ? 'answer' : `answer${messages.length}`}`
    messages.push({
      thread_id: 'general',
      id,
      kind,
      author: 'agent',
      text,
      ...(kind === 'card' ? { card_id: 'c_1' } : {}),
    } as MessageT)
    advance(500)
  }
  const reconnect = async () => {
    event({ type: 'output_audio_buffer.stopped' })
    await ask({ action: 'start', heard: ['m_answer'] })
    await ask({ action: 'joined', call_id: 'rtc_again' })
    event({ type: 'session.updated' })
    return sent.filter((s) => s.includes('"delivery":"m_answer"')).length
  }
  /** Moves the clock on, then asks. */
  const allowed = (ms = 0) => {
    clock.advance(ms)
    return alwaysAllowedNow(ctx, 'email')
  }
  /** A real folder for what other processes write, and a chat with its own session. */
  const useHome = () => {
    const home = tempHome('talos-spoken-')
    mkdirSync(join(home, 'run'))
    ctx.paths.home = home
    Object.assign(ctx.config.config, withTrip(ctx.config.config as never))
    return home
  }
  return {
    allowed,
    useHome,
    state,
    cards,
    voice,
    clock,
    ctx,
    sent,
    hungUp,
    event,
    words,
    start,
    advance,
    ask,
    spoken,
    reply,
    reconnect,
  }
}
