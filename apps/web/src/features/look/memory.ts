// What this page session has learned about its own 3D: once it has failed, or measured slow twice in a row, it stays on the short
// crossfade until the page is reloaded. Held in memory on purpose: a device that was slow once may not be next time, and nothing
// here is worth writing to storage.
export interface LookMemory {
  broken: boolean
  why: 'no-webgl' | 'chunk' | 'slow' | 'late' | 'not-ready' | 'gl-lost' | null
  /** Switches in a row that measured slow; a switch that measured fine puts it back to 0. One bad switch costs only itself. */
  slowStrikes: number
  /** GL contexts lost this session; after `MAX_LOSSES` the session stays on the crossfade (a phone that keeps losing it is out of memory) */
  losses: number
}

/** The context may be lost and the stage rebuilt this many times; the next loss ends 3D for the session. */
export const MAX_LOSSES = 3

export const lookMemory: LookMemory = { broken: false, why: null, slowStrikes: 0, losses: 0 }

export function resetLookMemory() {
  lookMemory.broken = false
  lookMemory.why = null
  lookMemory.slowStrikes = 0
  lookMemory.losses = 0
}

export function createLookMemory(): LookMemory {
  return { broken: false, why: null, slowStrikes: 0, losses: 0 }
}
