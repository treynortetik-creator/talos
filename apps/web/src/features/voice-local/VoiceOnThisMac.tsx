// Settings > Voice > "Voice on your Mac (free, private)": a voice made on the Mac itself, so replies can be read aloud with no
// account and no key. The Mac does the work (download, remove, sample); this shows its state, polled while a download runs.
// A Mac that does not list voice-local/1 gets one plain line and no controls (it would refuse the frames).
import { RELAY_STORAGE_LOW, VOICE_LOCAL_FEATURE, VOICE_LOCAL_VOICES, voiceSize } from '@talos-app/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import type { VoiceLocalStatus } from '../../lib/v2Client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Button } from '../../ui/index.ts'
import { type AskMiss, askMacForFile, canAskMac } from '../threads/askMac.ts'
import { mediaUrl } from '../threads/media.ts'

export const VOICE_LOCAL_TEXT = {
  title: 'Voice on your Mac (free, private)',
  intro: 'Read replies aloud with a voice made on your Mac. It costs nothing and needs no account.',
  privacy:
    'Speech is made on your Mac. The finished audio still travels to your phone through your Talos server, like any reply.',
  updateMac: 'Update Talos on your Mac to use a voice made there.',
  get offline() {
    return macWords("Your Mac is offline, so this can't be changed now.")
  },
  say: 'Reading aloud with the built-in Mac voice for now.',
  partial: 'A download was started and not finished. Try again, or remove what is there.',
  local: 'Speech is made on your Mac.',
  command: 'Reading aloud with your own voice command.',
  ownFirst: 'Your own voice command is used first. Choose "Your Mac only" below to use this voice instead.',
  fetching: 'Getting the sample from your Mac…',
  cantPlay: "The sample couldn't be played here.",
} as const

const NOT_FETCHED = "Couldn't get the sample from your Mac. Tap Play sample to make it again."
/** Why the sample's file did not come back from the Mac, and what to do. */
const SAMPLE_MISS: Record<AskMiss, string> = {
  silent: "Your Mac didn't answer. Tap Play sample to try again.",
  get offline() {
    return macWords('Your Mac is offline. Tap Play sample when it is back.')
  },
  removed: NOT_FETCHED,
  full: `Couldn't get the sample from your Mac. ${RELAY_STORAGE_LOW.message}`,
  refused: NOT_FETCHED,
  app_offline: "You're offline. Tap Play sample when you're back online.",
  unpinned: "Your Mac hasn't confirmed this device yet. Tap Play sample once it has.",
}

const ENGINES: Array<['auto' | 'local' | 'openai', string]> = [
  ['auto', 'Automatic (your own command first, then your Mac)'],
  ['local', 'Your Mac only'],
  ['openai', 'Your own voice command'],
]

/** The owner's words for a failed ask. */
const errorText = (e: unknown): string =>
  e instanceof TalosClientError && e.code === 'mac_offline' ? VOICE_LOCAL_TEXT.offline : String((e as Error).message)

export function VoiceOnThisMac({ readOnly, pollMs = 2000 }: { readOnly: boolean; pollMs?: number }) {
  const client = useTalosClient()
  const feature = useFeature(VOICE_LOCAL_FEATURE)
  const vl = client.voiceLocal
  const [st, setSt] = useState<VoiceLocalStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const preview = useRef<HTMLAudioElement | null>(null)
  /** The sample's file has left the relay and is on its way back from the Mac. */
  const [fetching, setFetching] = useState(false)
  const endAsk = useRef<(() => void) | null>(null)
  const stopPreview = useCallback(() => {
    preview.current?.pause()
    preview.current = null
    endAsk.current?.()
    endAsk.current = null
    setFetching(false)
  }, [])
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stopPreview()
    }
  }, [stopPreview])

  const run = useCallback(async (f: () => Promise<VoiceLocalStatus>) => {
    setError(null)
    setBusy(true)
    try {
      const s = await f()
      if (alive.current) setSt(s)
      return s
    } catch (e) {
      if (alive.current) setError(errorText(e))
      return undefined
    } finally {
      if (alive.current) setBusy(false)
    }
  }, [])

  const on = feature === 'on' && Boolean(vl)
  useEffect(() => {
    if (!on || !vl) return
    vl.status().then(
      (s) => alive.current && setSt(s),
      (e) => alive.current && setError(errorText(e)),
    )
  }, [on, vl])

  // poll while a download runs
  const installing = st?.phase === 'installing' || st?.phase === 'removing'
  useEffect(() => {
    if (!on || !vl || !installing) return
    // Only while the tab is visible: one ask at a time, and one at once on return.
    let inflight = false
    let gen = 0
    const poll = () => {
      if (inflight) return
      inflight = true
      const mine = gen
      vl.status().then(
        (s) => {
          inflight = false
          if (alive.current && mine === gen) setSt(s)
        },
        () => {
          inflight = false
        },
      )
    }
    let t: ReturnType<typeof setInterval> | null = null
    const stop = () => {
      if (t !== null) clearInterval(t)
      t = null
      gen++ // a reply to an ask made before hiding is stale
      inflight = false
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        poll()
        if (t === null) t = setInterval(poll, pollMs)
      } else stop()
    }
    if (document.visibilityState === 'visible') t = setInterval(poll, pollMs)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [on, vl, installing, pollMs])

  if (feature === 'off' || !vl) {
    return (
      <section
        className="flex flex-col gap-1"
        id="voice-on-mac"
        data-testid="voice-local"
        aria-label={VOICE_LOCAL_TEXT.title}
      >
        <h3 className="m-0 text-base font-semibold">{VOICE_LOCAL_TEXT.title}</h3>
        <p className="m-0 text-sm text-text-2">{VOICE_LOCAL_TEXT.updateMac}</p>
      </section>
    )
  }

  const disabled = readOnly || busy || feature !== 'on'
  const ready = st?.phase === 'ready'
  const lowDisk = st !== null && st.freeMb < st.needMb
  const play = async () => {
    if (!st) return
    stopPreview()
    const s = await run(() => vl.sample(st.voice))
    if (!alive.current) return
    const media = s?.media
    if (!media) {
      if (s?.message && s.phase !== 'failed') setError(s.message)
      return
    }
    const a = new Audio(`${mediaUrl(media.media_id)}?c=2`)
    preview.current = a
    let asked = false
    /** The Mac sent the file again: an error after that is real. */
    let back = false
    const fail = (text: string) => {
      stopPreview() // no sound may start after this: a file that comes late waits for the next tap
      setError(text)
    }
    // The browser tells of a failed load twice (the event and play()'s rejection), in either order: one ask.
    const loadFailed = () => {
      if (preview.current !== a || (asked && !back)) return
      if (back || !canAskMac(client)) return fail(VOICE_LOCAL_TEXT.cantPlay)
      asked = true
      setError(null)
      setFetching(true)
      const end = askMacForFile(client, media, {
        ready: () => {
          back = true
          setFetching(false)
          a.src = `${mediaUrl(media.media_id)}?c=2&r=1`
          start()
        },
        miss: (why) => fail(SAMPLE_MISS[why]),
      })
      if (preview.current === a) endAsk.current = end
      else end() // it failed in the ask itself (this app is offline)
    }
    const start = () => {
      const load = back
      void a.play().catch(() => {
        // Pausing a pending play can reject its promise after another sample has started; so can loading the file again.
        if (preview.current !== a || load !== back) return
        if (a.error) loadFailed()
        else if (!asked || back) setError(VOICE_LOCAL_TEXT.cantPlay) // the file is there, the browser refused the sound
      })
    }
    a.addEventListener('ended', () => {
      if (preview.current === a) preview.current = null
    })
    a.addEventListener('error', loadFailed)
    start()
  }

  return (
    <section
      className="flex flex-col gap-3"
      id="voice-on-mac"
      data-testid="voice-local"
      aria-label={VOICE_LOCAL_TEXT.title}
    >
      <h3 className="m-0 text-base font-semibold">{VOICE_LOCAL_TEXT.title}</h3>
      <p className="m-0 text-sm text-text-2">{VOICE_LOCAL_TEXT.intro}</p>

      {st && (
        <p className="m-0 text-sm" data-testid="voice-local-status">
          {ready && 'Ready. '}
          {st.phase === 'removing' && 'Removing… '}
          {st.phase === 'installing' && `Downloading… ${st.percent ?? 0}% `}
          {st.phase === 'partial' && `${VOICE_LOCAL_TEXT.partial} `}
          {st.using === 'command'
            ? VOICE_LOCAL_TEXT.command
            : st.using === 'local'
              ? VOICE_LOCAL_TEXT.local
              : VOICE_LOCAL_TEXT.say}
        </p>
      )}
      {st?.phase === 'installing' && (
        <div
          role="progressbar"
          aria-label="Download progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={st.percent ?? 0}
          className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
        >
          <div className="h-full bg-accent" style={{ width: `${st.percent ?? 0}%` }} />
        </div>
      )}
      {st?.phase === 'failed' && st.message && (
        <p role="alert" className="m-0 text-sm text-danger">
          {st.message}
        </p>
      )}

      {st && !ready && !installing && (
        <div className="flex flex-col gap-1">
          <Button
            onClick={() => void run(() => vl.install())}
            disabled={disabled || lowDisk}
            variant="primary"
            className="self-start"
          >
            {st.phase === 'failed' || st.phase === 'partial'
              ? 'Try again'
              : `Download (needs ${voiceSize(st.needMb, 'up')} free)`}
          </Button>
          {lowDisk && (
            <p className="m-0 text-sm text-text-2">
              Not enough room: this needs {voiceSize(st.needMb, 'up')} free and your Mac has {voiceSize(st.freeMb)}{' '}
              free.
            </p>
          )}
        </div>
      )}

      {st && (
        <div className="flex flex-col gap-1">
          <label htmlFor="voice-local-voice" className="text-sm font-medium">
            Voice
          </label>
          <select
            id="voice-local-voice"
            value={st.voice}
            disabled={disabled}
            onChange={(e) => void run(() => vl.set({ voice: e.target.value }))}
            className="min-h-11 rounded-button border border-line bg-surface px-3 text-text disabled:opacity-50"
          >
            {VOICE_LOCAL_VOICES.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
          <Button onClick={() => void play()} disabled={disabled} className="self-start">
            Play sample
          </Button>
          {!ready && (
            <p className="m-0 text-xs text-text-2">Until the download is done the sample plays in the Mac voice.</p>
          )}
        </div>
      )}

      {st && (st.hasCommand || st.engine === 'openai') && (
        <div className="flex flex-col gap-1">
          <label htmlFor="voice-local-engine" className="text-sm font-medium">
            Which voice reads aloud
          </label>
          <select
            id="voice-local-engine"
            value={st.engine}
            disabled={disabled}
            onChange={(e) => void run(() => vl.set({ engine: e.target.value as 'auto' | 'local' | 'openai' }))}
            className="min-h-11 rounded-button border border-line bg-surface px-3 text-text disabled:opacity-50"
          >
            {ENGINES.map(([v, label]) => {
              const unavailable = v === 'openai' && !st.hasCommand
              return (
                <option key={v} value={v} disabled={unavailable}>
                  {unavailable ? `${label} (unavailable)` : label}
                </option>
              )
            })}
          </select>
          {ready && st.engine === 'auto' && <p className="m-0 text-xs text-text-2">{VOICE_LOCAL_TEXT.ownFirst}</p>}
        </div>
      )}

      {(ready || st?.phase === 'failed' || st?.phase === 'partial') && (
        <Button onClick={() => void run(() => vl.remove())} disabled={disabled} className="self-start">
          Remove this voice
        </Button>
      )}
      {fetching && (
        <p role="status" className="m-0 text-sm text-text-2">
          {VOICE_LOCAL_TEXT.fetching}
        </p>
      )}
      {error && (
        <p role="alert" className="m-0 text-sm text-danger">
          {error}
        </p>
      )}
      {error && !st && (
        <Button onClick={() => void run(() => vl.status())} disabled={disabled} className="self-start">
          Try again
        </Button>
      )}
      <p className="m-0 text-xs text-text-2">{VOICE_LOCAL_TEXT.privacy}</p>
    </section>
  )
}
