export type Gaze = { yaw: number; pitch: number }
export const neutral: Gaze = { yaw: 0, pitch: 0 }

// Project a screen offset onto a point one mascot-width in front of the face.
// Coordinates are continuous cell offsets until the last step of animation.
export function gazeAt(dx: number, dy: number, size: number): Gaze {
  const depth = Math.max(1, size)
  const angle = (offset: number) => Math.atan2(offset, depth) / (Math.PI / 4)
  return {
    yaw: Math.max(-3, Math.min(3, angle(dx) * 3)),
    pitch: Math.max(-1, Math.min(1, angle(dy))),
  }
}

export function gazeFrame({ yaw, pitch }: Gaze): number {
  return Math.round(pitch + 1) * 7 + Math.round(yaw + 3)
}

export function easeGaze(from: Gaze, to: Gaze, elapsedMs: number): Gaze {
  const remaining = Math.exp(-Math.max(0, elapsedMs) / 90)
  const approach = (a: number, b: number) => (Math.abs(a - b) * remaining < 0.001 ? b : b + (a - b) * remaining)
  return { yaw: approach(from.yaw, to.yaw), pitch: approach(from.pitch, to.pitch) }
}
