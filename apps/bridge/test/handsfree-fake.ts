import type { FrameOf, HandsfreeRequest, MessageT } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import type { BridgeContext } from '../src/context.ts'
import type { LiveEvent } from '../src/handsfree/realtime.ts'
import { Handsfree } from '../src/handsfree/service.ts'
import { noteOwnerDevice } from '../src/inbound-messages.ts'

export function fakeCall() {
  const clock = fakeClock()
  const kv = new Map<string, string>()
  const sent: string[] = []
  const hungUp: number[] = []
  const messages: MessageT[] = []
  const socket = { send: (s: string) => sent.push(s), close: () => {} } as unknown as WebSocket
  const ctx = {
    clock,
    paths: { home: process.env.TALOS_APP_HOME },
    config: {
      thread: (id: string) => ({ id, name: 'Trip' }),
      config: { threads: [], timezone: 'UTC', always_allow: [{ kind: 'email', destination: null }] },
      refresh() {},
    },
    ledger: { get: () => undefined },
    seen: { unansweredIds: () => new Set() },
    store: {
      kvSet: (k: string, v: string) => kv.set(k, v),
      kvGet: (k: string) => kv.get(k),
      kvKeys: (prefix: string) => [...kv.keys()].filter((k) => k.startsWith(prefix)),
      kvDelete: (k: string) => kv.delete(k),
      page: () => ({ messages }),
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
  const reply = () => {
    event({ type: 'output_audio_buffer.stopped' })
    messages.push({
      thread_id: 'general',
      id: 'm_answer',
      kind: 'text',
      author: 'agent',
      text: 'Two lemons.',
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
  return { voice, clock, ctx, sent, hungUp, event, start, advance, ask, spoken, reply, reconnect }
}
