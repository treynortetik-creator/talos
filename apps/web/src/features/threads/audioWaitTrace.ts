// The message audio player's slow-wait trace (audioPlayer.ts is the player and lends this what it needs): `stalled` or
// `waiting` is normal for a moment; one that outlasts STALL_TRACE_MS while the clip should be playing is recorded.
import { STALL_TRACE_MS } from '../problems/audioTrace.ts'

export type WaitTraceHost = {
  element(): HTMLAudioElement | null
  /** A clip is loaded and should be playing. */
  playing(): boolean
  /** The element has moved from second `at`. */
  moved(a: HTMLAudioElement, at: number): boolean
  trace(event: 'stalled' | 'waiting'): void
}

export function createWaitTrace(host: WaitTraceHost) {
  let timer: ReturnType<typeof setTimeout> | null = null
  const clear = (): void => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  return {
    clear,
    arm(event: 'stalled' | 'waiting'): void {
      clear()
      if (!host.playing()) return
      const at = host.element()?.currentTime ?? 0
      timer = setTimeout(() => {
        timer = null
        const b = host.element()
        if (!b || !host.playing() || b.paused) return
        if (b.readyState >= 3 && host.moved(b, at)) return
        host.trace(event)
      }, STALL_TRACE_MS)
    },
  }
}
