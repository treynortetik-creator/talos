import { isHandsfreePath } from '@talos-app/protocol'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { isNativeShell } from '../../lib/native.ts'
import { getPlatform } from '../../lib/platform.ts'
import { holdUnsaved } from '../../lib/reloadHold.ts'
import { useTheme } from '../../lib/theme.ts'
import { CardView } from '../cards/index.tsx'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { useMediaQuery } from '../settings/useMedia.ts'
import { useVisibleThreads } from '../threads/useThreads.ts'
import { CardSlot } from './card-slot.tsx'
import { Conversation, type Display } from './conversation.ts'
import { handsfreeHere, phoneAudio, useMicReason } from './phone.ts'
import { useHandsfreeStatus } from './settings.tsx'
import './screen.css'

const reason: Record<string, string> = {
  stop: 'The microphone is off.',
  silence: 'No one spoke for five minutes.',
  unheard: 'No one spoke for half an hour. The microphone is off.',
  cap: 'You reached your monthly limit.',
  failed: 'Couldn’t connect. Try again.',
  offline: 'Your Mac is offline.',
  busy: 'Hands-free is already on another device.',
  mic: 'Allow microphone access, then try again.',
  unverified: 'Talos can’t confirm your Mac right now.',
  off: 'Turn on Hands-free in Voice settings.',
  no_key: 'Save an OpenAI key on your Mac to talk hands-free.',
  refused: 'Your OpenAI key didn’t work.',
  chat: 'Choose another chat.',
  left: 'You left Talos, so the microphone is off.',
  interrupted: 'A call or another sound ended it. The microphone is off.',
  missed: 'I missed that. Please say it again.',
}
/** Why it is paused (the iPhone app). */
const pause: Record<string, string> = {
  interrupted: 'Something else is using the sound.',
  route: 'Your headphones or car disconnected.',
  closed: 'The microphone closed.',
}
const label = {
  paused: 'Paused',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  signal: 'No signal',
  connecting: 'Starting…',
  limit: 'Limit reached',
  start: 'Hands-free',
  ended: 'Ended',
}

function Mic() {
  return (
    <svg aria-hidden="true" viewBox="0 0 100 112" fill="currentColor">
      <rect x="32" y="2" width="36" height="68" rx="18" />
      <path d="M12 51a38 38 0 0 0 76 0M50 89v21" stroke="currentColor" strokeWidth="10" fill="none" />
    </svg>
  )
}
function SymbolFor({ phase }: { phase: Display['phase'] }) {
  if (phase === 'listening') return <Mic />
  if (phase === 'signal')
    return (
      <svg aria-hidden="true" viewBox="0 0 100 100" fill="currentColor">
        <path opacity=".55" d="M5 67h16v23H5zM30 49h16v41H30zM55 31h16v59H55zM80 13h16v77H80z" />
        <path stroke="currentColor" strokeWidth="12" d="M7 7l86 86" />
      </svg>
    )
  if (phase === 'speaking')
    return (
      <svg aria-hidden="true" viewBox="0 0 200 130" fill="currentColor">
        {[38, 78, 126, 63, 103, 48, 88, 33].map((h, i) => (
          <rect key={h} x={i * 26} y={(130 - h) / 2} width="15" height={h} rx="8" />
        ))}
      </svg>
    )
  return (
    <svg aria-hidden="true" viewBox="0 0 116 40" fill="currentColor">
      {[18, 58, 98].map((x) => (
        <circle key={x} cx={x} cy="20" r="15" />
      ))}
    </svg>
  )
}

export function HandsfreeScreen() {
  const client = useTalosClient()
  const main = useTalos((s) => s.config?.default_thread)
  const connected = useTalos((s) => s.connection === 'online')
  const mac = useTalos((s) => s.presence.bridge_online)
  const chats = useVisibleThreads()
  const { status, online } = useHandsfreeStatus()
  const theme = useTheme()
  const dark = useMediaQuery('(prefers-color-scheme: dark)')
  const night = theme === 'dark' || (theme === 'system' && dark)
  const [view, set] = useState<Display>({
    phase: 'start',
    thread: new URLSearchParams(location.search).get('chat') ?? '',
    mic: false,
    words: '',
  })
  const call = useRef<Conversation | null>(null)
  const { mic, phase, words, offer } = view
  const active = phase !== 'start' && phase !== 'ended'
  const thread = chats.find((t) => t.id === view.thread) ?? chats.find((t) => t.id === main) ?? chats[0]
  // "I need your OK on the screen": the card of this conversation, answered by a tap like everywhere else. Older ones stay in the chat.
  const waiting = useAwaitingOwner(thread?.id)
  const accepted = useAwaitingOwner(view.answer ?? thread?.id)
  const before = useRef<ReadonlySet<string>>(new Set())
  const fresh = (c: { id: string }) => !before.current.has(c.id)
  const card = active && phase !== 'signal' ? (accepted.findLast(fresh) ?? waiting.findLast(fresh)) : undefined
  const said = useMicReason(view.problem)
  const problem = said ?? (status && !status.enabled ? 'off' : status && !status.has_key ? 'no_key' : undefined)
  const key = problem === 'no_key' || problem === 'refused'
  const exit = (id?: string) => location.replace(id ? `/t/${encodeURIComponent(id)}` : '/')
  const begin = async () => {
    if (key) {
      const answer = await client.handsfree?.({ action: 'ask_key' }).catch(() => null)
      if (answer && !answer.problem) exit(main)
      else set({ ...view, problem: 'failed' })
      return
    }
    if (!thread || !isHandsfreePath(location.pathname) || document.hidden) return
    before.current = new Set(client.store.getState().cards.map((c) => c.id))
    const app = detectShell() === 'desktop' ? 'mac' : isNativeShell() && handsfreeHere()
    const c = new Conversation(client, thread.id, set, app)
    call.current = c
    void c.start()
  }
  useLayoutEffect(() => {
    if (!mic) return
    const frame = requestAnimationFrame(() => void call.current?.openMic())
    return () => cancelAnimationFrame(frame)
  }, [mic])
  useEffect(() => {
    if (!active) return
    if (connected && !mac) call.current?.leave('offline')
    else if (!connected && phase !== 'signal') call.current?.lost()
    else if (connected && phase === 'signal') call.current?.online()
  }, [connected, mac, active, phase])
  // In a browser the page asks for the screen to stay on. The two apps hold it themselves while the microphone is active,
  // since such a request can be refused there. A paused conversation lets the screen sleep.
  const awake = active && phase !== 'paused'
  useLayoutEffect(() => {
    if (!awake) return
    let gone = false
    let unlock = () => {}
    void getPlatform()
      .wakeLock.acquire()
      .then((r) => {
        if (gone) r()
        else unlock = r
      })
    return () => {
      gone = true
      unlock()
    }
  }, [awake])
  useLayoutEffect(() => {
    if (!active) return
    const release = holdUnsaved()
    const stop = () => call.current?.stop()
    const done = phoneAudio((e) => call.current?.system(e))
    // Locked or left: the conversation ends. The iPhone app says why when the person is back.
    const hidden = () => {
      if (document.hidden) call.current?.leave(isNativeShell() ? 'left' : 'stop')
    }
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      stop()
      done()
      release()
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [active])
  const change = (id: string) => (active ? call.current?.choose(id) : set({ ...view, thread: id }))
  const title = key ? 'Hands-free' : label[phase]
  // the sign is up before the microphone opens, and the browser or the phone may have to ask first
  const opening = mic ? view.opening : undefined
  const step = opening && phase === 'listening' ? 'connecting' : phase
  return (
    <main
      className="hf"
      data-night={night}
      data-mic={mic}
      data-phase={offer && mic ? 'offer' : card ? 'card' : phase}
      data-active={active}
    >
      <label className="hf-chat" data-mask="">
        <span>{thread?.name ?? 'Main chat'}</span>
        <svg aria-hidden="true" viewBox="0 0 48 48">
          <path d="M17 21l7 7 7-7" fill="none" stroke="currentColor" strokeWidth="3" />
        </svg>
        <select
          aria-label="Choose a chat"
          value={thread?.id ?? ''}
          disabled={active && !mic}
          onChange={(e) => change(e.target.value)}
        >
          {chats.map((t) => (
            <option value={t.id} key={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </label>
      <div className="hf-key" />
      <div className="hf-field">
        {mic && (
          <div className="hf-mic">
            <Mic />
            {opening === 'asked' ? 'Waiting for permission' : opening ? 'Microphone starting…' : 'Microphone on'}
          </div>
        )}
        {!active ? (
          <>
            <h1>{title}</h1>
            <p className="hf-lead">
              {!online ? (
                'Waiting for your Mac…'
              ) : problem ? (
                (reason[problem] ?? reason.stop)
              ) : (
                <>
                  Tap once,
                  <br />
                  then just talk.
                </>
              )}
            </p>
            <button className="hf-exit" type="button" onClick={() => exit(thread?.id)}>
              Exit
            </button>
          </>
        ) : offer && mic ? (
          <>
            <p className="hf-question" data-mask="">
              {chats.find((t) => t.id === offer)?.name ?? 'Another chat'} has an answer. Want to hear it?
            </p>
            <div className="hf-choice">
              {[true, false].map((yes) => (
                <button type="button" key={String(yes)} onClick={() => call.current?.offer(yes)}>
                  {yes ? 'Yes' : 'No'}
                </button>
              ))}
            </div>
          </>
        ) : phase === 'paused' ? (
          <>
            <h2 aria-live="polite">{label.paused}</h2>
            <p className="hf-lead">{pause[problem ?? 'closed'] ?? pause.closed}</p>
            <button className="hf-exit" type="button" onClick={() => call.current?.resume()}>
              Go on
            </button>
          </>
        ) : card ? (
          <CardSlot key={card.id}>
            <CardView
              card={card}
              threadName={chats.find((t) => t.id === card.thread_id)?.name ?? ''}
              ownThread={card.thread_id === thread?.id}
            />
          </CardSlot>
        ) : (
          <>
            <div className="hf-glyph">
              <SymbolFor phase={step} />
            </div>
            <h2 aria-live="polite">{label[step]}</h2>
            <div className="hf-said" data-mask="">
              {mic && problem === 'missed' ? (
                <small>{reason.missed}</small>
              ) : phase === 'speaking' ? (
                <small>Tap anywhere to cut in</small>
              ) : (
                words && <small>{phase === 'signal' ? 'Your words' : 'You said'}</small>
              )}
              {words && <p>“{words}”</p>}
            </div>
            {phase === 'speaking' && (
              <button type="button" aria-label="Cut in" className="hf-cut" onClick={() => call.current?.cut()} />
            )}
          </>
        )}
      </div>
      {active ? (
        <button type="button" className="hf-bottom" onClick={() => call.current?.stop()}>
          <span />
          Stop
        </button>
      ) : (
        <button
          type="button"
          className="hf-bottom"
          disabled={!online || !status?.enabled || !thread}
          onClick={() => void begin()}
        >
          {!key && <span />}
          {key ? 'Open private card' : phase === 'ended' ? 'Start again' : 'Start'}
        </button>
      )}
    </main>
  )
}
