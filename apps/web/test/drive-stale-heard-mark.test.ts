import { AgentConfig, type MessageT } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { DriveController } from '../src/features/drive/controller.ts'
import { createVoiceQueue } from '../src/features/drive/queue.ts'
import { createFakeClient } from '../src/lib/fakeClient.ts'

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
let n = 0
const id = () => `m_01JBF3V7Q8K2M4N6P8R0S2T4${String(n++).padStart(2, '0')}`
class Audio extends EventTarget {
  src = ''
  currentTime = 0
  duration = Number.NaN
  paused = true
  playbackRate = 1
  defaultPlaybackRate = 1
  load() {}
  play() {
    this.paused = false
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  }
  pause() {
    this.paused = true
    this.dispatchEvent(new Event('pause'))
  }
}

it('a Heard mark saved in an earlier drive window is not used for a new window', () => {
  const client = createFakeClient({ now: () => NOW })
  client.store.setState((s) => ({ ...s, cards: [] }))
  const timers: { fn: () => void; at: number; h: number }[] = []
  let clock = 0
  let h = 0
  const spoken: string[] = []
  // biome-ignore lint/style/useConst: assigned after the queue callbacks capture it
  let drive!: DriveController
  const queue = createVoiceQueue({
    audio: new Audio() as unknown as HTMLAudioElement,
    speed: () => 1,
    onStart: (i) => drive.onClipStart(i),
    onFail: (i) => drive.onClipFail(i),
  })
  // Drive A (ends NOW + 2 h) was on when iOS killed the app; its mark was never cleared
  let heard: { seq: number; until: number } | null = { seq: 5, until: NOW + 2 * 3600_000 }
  drive = new DriveController({
    client,
    queue,
    speech: { speak: (t) => void spoken.push(t), cancel: () => {} },
    persist: {
      loadHeard: () => heard,
      saveHeard: (x) => {
        heard = x
      },
      loadTouch: () => null,
      saveTouch: () => {},
    },
    setTimeout: (fn, ms) => {
      timers.push({ fn, at: clock + ms, h: ++h })
      return h
    },
    clearTimeout: (x) => {
      const i = timers.findIndex((t) => t.h === x)
      if (i >= 0) timers.splice(i, 1)
    },
    fallbackEnabled: () => true,
    loadThread: () => 'general',
    saveThread: () => {},
  })
  const advance = (ms: number) => {
    clock += ms
    for (const t of [...timers].filter((x) => x.at <= clock)) {
      timers.splice(timers.indexOf(t), 1)
      t.fn()
    }
  }
  const push = (m: Partial<MessageT>) =>
    client.store.setState((s) => {
      const msg = {
        id: id(),
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: new Date(NOW).toISOString(),
        ...m,
      } as MessageT
      return { ...s, messages: { ...s.messages, [msg.thread_id]: [...(s.messages[msg.thread_id] ?? []), msg] } }
    })
  drive.watch() // relaunched with driving OFF
  push({ seq: 6, text: 'Old reply read at the desk.' })
  push({ seq: 7, text: 'Another old one.' })
  advance(60_000)
  expect(spoken).toEqual([])
  drive.claim() // Start driving: NEW window NOW + 1 h
  client.store.setState((s) => ({
    ...s,
    config: AgentConfig.parse({
      ...s.config,
      voice_notes: { ...s.config?.voice_notes, driving_until: new Date(NOW + 3600_000).toISOString() },
    }),
  }))
  advance(30_000)
  expect(spoken).toEqual([])
})
