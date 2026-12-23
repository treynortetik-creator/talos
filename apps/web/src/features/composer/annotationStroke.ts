// Ported from t3code apps/web/src/lib/annotationStroke.ts, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The line a pen stroke draws: a smooth curve through the points the finger or mouse passed.
export type Point = { readonly x: number; readonly y: number }

// Setting a path's `d` makes Chromium parse the whole string again, so a long
// stroke is drawn as a run of paths and only the last one is rewritten per move.
const STROKE_SEGMENTS_PER_PATH = 100

export interface StrokeGeometry {
  readonly points: Point[]
  // The curve through the newest point is still open: where it ends depends on
  // the point after it. This holds only the settled segments of the last path.
  openPath: string
  openSegments: number
}

export function startStroke(point: Point): StrokeGeometry {
  return {
    points: [point],
    openPath: `M ${point.x} ${point.y}`,
    openSegments: 0,
  }
}

// Returns the final `d` of the path this point filled, if it filled one.
export function addStrokePoint(geometry: StrokeGeometry, point: Point): string | null {
  const previous = geometry.points[geometry.points.length - 1] as Point
  let closedPath: string | null = null
  if (geometry.points.length > 1) {
    const midX = (previous.x + point.x) / 2
    const midY = (previous.y + point.y) / 2
    geometry.openPath += ` Q ${previous.x} ${previous.y} ${midX} ${midY}`
    geometry.openSegments += 1
    if (geometry.openSegments === STROKE_SEGMENTS_PER_PATH) {
      closedPath = geometry.openPath
      geometry.openPath = `M ${midX} ${midY}`
      geometry.openSegments = 0
    }
  }
  geometry.points.push(point)
  return closedPath
}

export function openStrokePath(geometry: StrokeGeometry): string {
  const last = geometry.points[geometry.points.length - 1] as Point
  return `${geometry.openPath} L ${last.x} ${last.y}`
}
