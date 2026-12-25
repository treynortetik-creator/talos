// The lock-screen controls and the audio route of the message audio player (audioPlayer.ts is the player and lends this
// what it needs): the title and the Play, Pause and seek handlers the system shows, the clock it runs, and the iPhone audio
// route ('playing' takes it, 'paused' holds it quietly so the lock screen stays Talos's, 'none' gives it back).
import { type AudioInterruption, getPlatform } from '../../lib/platform.ts'
import type { AudioItem } from './audioTypes.ts'

/** Whether the system can show and drive playback controls for a clip (lock screen, Control Center, media keys): a capability of this device. */
export function mediaControlsAvailable(): boolean {
  try {
    return getPlatform().mediaSession.controls?.() === true
  } catch {
    return false
  }
}

type Controls = {
  play: () => void
  pause: () => void
  seekbackward: () => void
  seekforward: () => void
  seekto: (t: number) => void
}

export type LockScreenHost = {
  item(): AudioItem | null
  /** The clip's length and where it is, in seconds (over the whole clip). */
  position(): { duration: number; position: number }
  /** The rate the clock runs at: 0 while stopped, or wanted but not moving yet (so the clock does not run ahead of the sound). */
  rate(playing: boolean): number
  controls: Controls
  /** The iPhone app's word that a call (or Siri, an alarm) began or ended: listened for from the first session held. */
  onInterruption(e: AudioInterruption): void
}

export class LockScreen {
  /** The lock-screen controls are set (cleared by `release`). */
  held = false
  /**
   * The audio route: 'playing' (category playback, taking the route), 'paused' (a clip is loaded and stopped; held but quiet so
   * the lock screen stays Talos's), or 'none' (given back: music resumes, the microphone and calls own the route).
   */
  route: 'none' | 'playing' | 'paused' = 'none'

  constructor(private host: LockScreenHost) {}

  /** Hear of calls and lost headphones from now on (takes no route). */
  listen(): void {
    getPlatform().audioSession.onInterruption?.(this.host.onInterruption)
  }

  /** The lock-screen controls for the loaded clip; the audio route too only when `route` (a clip that is playing). */
  apply(route: boolean): Promise<void> | undefined {
    const it = this.host.item()
    if (!it) return undefined
    const p = getPlatform()
    this.held = true
    this.listen()
    let answer: Promise<void> | undefined
    if (route) {
      this.route = 'playing'
      const r = p.audioSession.set('playback') as Promise<void> | undefined
      if (r && typeof r.then === 'function') answer = r // the iPhone app answers; a browser returns nothing
    }
    p.mediaSession.set({ title: it.title, artist: 'Talos' }, this.host.controls)
    this.push(route)
    return answer
  }

  /**
   * Tells the lock screen where the clip is and whether it is moving (audit D37). Called on the 5 s tick, on a seek, on pause
   * and play, on a speed change and when the length becomes known. `playing` is passed for the instant before the element's
   * own event lands. Does nothing without a held session: a tick that fires after a stop cannot revive it.
   */
  push(playing: boolean): void {
    if (!this.host.item() || !this.held) return
    getPlatform().mediaSession.position?.({ ...this.host.position(), rate: this.host.rate(playing) })
  }

  /**
   * A pause. With a clip still loaded the route stays held but quiet ('paused': not mixing, so iOS keeps Talos as the Now Playing
   * app and the lock screen's Play and scrubber stay live). `handOver` gives it back instead ('auto': music resumes), for a
   * Drive, which is about to own the route itself; so does a pause with nothing loaded. A pause the SYSTEM caused (`bySystem`)
   * changes only what we remember: no call while iOS has the route; a later Play sends 'playback' again, a stop or hand-over
   * still gives it back.
   */
  releaseRoute(handOver = false, bySystem = false): void {
    if (this.route === 'none') return
    if (handOver || !this.host.item()) {
      this.route = 'none'
      getPlatform().audioSession.set('auto')
    } else if (this.route === 'playing') {
      this.route = 'paused'
      if (!bySystem) getPlatform().audioSession.set('paused')
    }
  }

  release(): void {
    this.route = 'none'
    if (!this.held) return
    this.held = false
    const p = getPlatform()
    p.mediaSession.clear()
    p.audioSession.set('auto')
  }
}
