import { vi } from 'vitest'
import type { Display } from '../src/features/handsfree/conversation.ts'
import type { PeerEvent } from '../src/features/handsfree/peer.ts'
import type { TalosClient } from '../src/lib/client.ts'

export const line: {
  event: (e: PeerEvent) => void
  open: boolean
  hold?: (why: 'closed') => void
  /** What opening the microphone throws, once. */
  refuses?: Error
} = { event: () => {}, open: false }
export class Peer {
  constructor(event: (e: PeerEvent) => void, _lost: () => void, hold?: (why: 'closed') => void) {
    line.event = event
    line.hold = hold
  }
  connect = async () => 'rtc_fake'
  open = async (granted: () => void) => {
    const no = line.refuses
    line.refuses = undefined
    if (no) throw no
    granted()
    line.open = true
    return true
  }
  cut() {}
  mute() {
    line.open = false
  }
  silence() {}
  close() {}
}
export class Tones {
  play() {}
  close() {}
}

export async function talk(on: boolean | 'mac' = false) {
  vi.useFakeTimers()
  // Loaded here: this file also stands in for peer.ts, which conversation.ts imports.
  const { Conversation } = await import('../src/features/handsfree/conversation.ts')
  const sent: string[] = []
  const asked: string[] = []
  const problems: string[] = []
  let news: (items: object[]) => void = () => {}
  const client = {
    handsfree: async (f: { action: string }) => {
      asked.push(f.action)
      if (f.action === 'start') {
        const problem = problems.shift()
        return problem ? { problem } : { pass: 'ek_fake', session_id: 'hf_fake' }
      }
      if (f.action !== 'next') return {}
      return { news: await new Promise<object[]>((done) => (news = done)) }
    },
    sendMessage: async (m: { text: string }) => void sent.push(m.text),
    store: { getState: () => ({ threads: [{ id: 'trip', name: 'Trip', archived: false }] }) },
  } as unknown as TalosClient
  const seen: Display[] = []
  const call = new Conversation(client, 'general', (s) => seen.push(s), on)
  void call.start()
  await vi.advanceTimersByTimeAsync(0)
  let n = 0
  /** A sentence heard to its end, not yet written down. */
  const begin = (item_id: string) => {
    for (const type of ['speech_started', 'speech_stopped']) line.event({ type: `input_audio_buffer.${type}`, item_id })
  }
  const write = (item_id: string, transcript: string) =>
    line.event({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
  const hear = (item_id: string, transcript: string) => {
    begin(item_id)
    write(item_id, transcript)
  }
  /** The voice's own response to the last sentence, cut off or finished. */
  const respond = (status: string, delta = '') => {
    line.event({ type: 'response.created', response: {} })
    line.event({ type: 'response.output_audio_transcript.delta', item_id: 'voice', delta })
    line.event({ type: 'response.done', response: { status, output: [{ type: 'message' }] } })
  }
  const tell = async (type: string, thread_id?: string, why?: string) => {
    news([{ n: ++n, type, thread_id, why }])
    await vi.advanceTimersByTimeAsync(0)
  }
  return { call, sent, asked, problems, begin, write, hear, respond, tell, now: () => seen.at(-1) as Display }
}

/** The real Peer over a fake microphone and a fake list of microphones. */
export async function realPeer(muted = false, { phone = true, readyState = 'live' } = {}) {
  const { Peer } = await vi.importActual<typeof import('../src/features/handsfree/peer.ts')>(
    '../src/features/handsfree/peer.ts',
  )
  const mic = { id: 'phone', listed: ['phone'], sent: 0 }
  const track: Record<string, unknown> = { muted, readyState, stop() {}, getSettings: () => ({ deviceId: mic.id }) }
  const devices: { ondevicechange?: (() => Promise<void>) | null } & Record<string, unknown> = {
    getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
    enumerateDevices: async () => mic.listed.map((deviceId) => ({ kind: 'audioinput', deviceId })),
  }
  vi.stubGlobal('document', { hidden: false })
  vi.stubGlobal('navigator', { mediaDevices: devices })
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      addTransceiver = () => ({ sender: { replaceTrack: async () => void mic.sent++ } })
      createDataChannel = () => ({})
    },
  )
  vi.stubGlobal(
    'Audio',
    class {
      play = async () => {}
    },
  )
  const said: string[] = []
  const peer: InstanceType<typeof Peer> = new Peer(
    () => {},
    () => said.push('lost'),
    (why) => {
      said.push(why)
      peer.mute() // as the conversation does
    },
    phone,
  )
  /** The phone now captures with `id`; `listed` is every microphone there is. */
  const route = async (id: string, listed: string[]) => {
    Object.assign(mic, { id, listed })
    await devices.ondevicechange?.()
  }
  return { peer, said, track, mic, route, devices }
}
