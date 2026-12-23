// Ported from t3code apps/web/src/components/chat/ImageAnnotationOverlay.tsx, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// T3's pen, arrow, Undo and Done, with Cancel in the same bar. Left out: text, the eraser and the choice of colours.
import { type PointerEvent, useEffect, useEffectEvent, useRef, useState } from 'react'
import { isMacPlatform } from '../../lib/keymap.ts'
import { MAX_UPLOAD_BYTES } from '../../lib/socket-constants.ts'
import { cn } from '../../ui/cn.ts'
import { IconArrowUpRight, IconClose, IconPencil, IconUndo } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { inkColour } from '../bugreport/ink.ts'
import { addStrokePoint, openStrokePath, type Point, type StrokeGeometry, startStroke } from './annotationStroke.ts'

const TOOLS = [
  { tool: 'draw', key: 'd', label: 'Draw', Icon: IconPencil },
  { tool: 'arrow', key: 'a', label: 'Arrow', Icon: IconArrowUpRight },
] as const
type AnnotationTool = (typeof TOOLS)[number]['tool']
type Size = { width: number; height: number }

/** One finished pen line or arrow, in the picture's own pixels. */
export type Mark = { readonly id: number; readonly color: string; readonly width: number; readonly path: string }

interface ActiveStroke {
  readonly kind: AnnotationTool
  readonly pointerId: number
  readonly color: string
  readonly width: number
  readonly geometry: StrokeGeometry
  readonly closedPaths: string[]
  readonly group: SVGGElement
  path: SVGPathElement
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const STROKE_SCREEN_WIDTH = 4
/** The most pixels a canvas may have on an iPhone (4096 x 4096): a larger one draws nothing. A larger photo is scaled down to it. */
const MAX_CANVAS_PIXELS = 4096 * 4096

/** The picture types a canvas can write back (T3 leaves HEIC out too); a GIF would lose its movement. */
export const canDrawOn = (file: File) => /^image\/(png|jpeg|webp)$/.test(file.type)

function annotatedFileName(name: string, from: string, to: string): string {
  if (from === to) return name
  const dot = name.lastIndexOf('.')
  return `${dot > 0 ? name.slice(0, dot) : name}.${to === 'image/jpeg' ? 'jpg' : 'png'}`
}

function arrowPath(from: Point, to: Point, width: number, image: Size) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const fraction = Math.min(
    1,
    dx === 0 ? 1 : ((dx > 0 ? image.width : 0) - from.x) / dx,
    dy === 0 ? 1 : ((dy > 0 ? image.height : 0) - from.y) / dy,
  )
  const length = Math.hypot(dx, dy) * fraction
  if (length < width) return null
  const tip = { x: from.x + dx * fraction, y: from.y + dy * fraction }
  const angle = Math.atan2(dy, dx)
  const head = Math.min(width * 4.5, length * 0.65)
  const headPoint = (angle: number) => ({ x: tip.x - head * Math.cos(angle), y: tip.y - head * Math.sin(angle) })
  const left = headPoint(angle - Math.PI / 7)
  const right = headPoint(angle + Math.PI / 7)
  return `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${left.x} ${left.y} L ${tip.x} ${tip.y} L ${right.x} ${right.y}`
}

/** A tool's button: its word is always there, under the icon on a phone and beside it on a wide screen. */
const TOOL_CLASS =
  'px-2 max-sm:h-auto max-sm:min-h-12 max-sm:min-w-13 max-sm:flex-col max-sm:gap-0.5 max-sm:py-1 max-sm:text-xs'

/** Paints the marks over the original pixels, the way up the picture is shown; `null` when the browser cannot draw or encode it. */
async function flattenAnnotatedImage(
  file: File,
  picture: HTMLImageElement,
  marks: ReadonlyArray<Mark>,
): Promise<File | null> {
  const { naturalWidth, naturalHeight } = picture
  const scale = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / (naturalWidth * naturalHeight)))
  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(naturalWidth * scale)
  canvas.height = Math.floor(naturalHeight * scale)
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(picture, 0, 0, canvas.width, canvas.height)
  context.scale(canvas.width / naturalWidth, canvas.height / naturalHeight)
  context.lineCap = 'round'
  context.lineJoin = 'round'
  for (const mark of marks) {
    context.strokeStyle = mark.color
    context.lineWidth = mark.width
    context.stroke(new Path2D(mark.path))
  }
  const encode = (type: string) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.92))
  let blob = await encode(file.type)
  if (blob && blob.size > MAX_UPLOAD_BYTES) blob = await encode('image/jpeg')
  if (!blob) return null
  // Safari cannot write WebP and gives a PNG: the name follows what the bytes are
  return new File([blob], annotatedFileName(file.name, file.type, blob.type), {
    type: blob.type,
    lastModified: Date.now(),
  })
}

/**
 * Draws over an image in place: the surface covers the image exactly and the toolbar floats
 * above it, so nothing around the image moves while editing.
 */
export function ImageAnnotationOverlay({
  file,
  picture,
  marks,
  setMarks,
  saving,
  setSaving,
  onSave,
  onExit,
}: {
  file: File
  /** The loaded picture under the surface. */
  picture: HTMLImageElement
  marks: readonly Mark[]
  setMarks: (next: (cur: readonly Mark[]) => readonly Mark[]) => void
  saving: boolean
  setSaving: (saving: boolean) => void
  onSave: (file: File) => void
  /** Leaves without changing the image. */
  onExit: () => void
}) {
  const size: Size = { width: picture.naturalWidth, height: picture.naturalHeight }
  const [tool, setTool] = useState<AnnotationTool>('draw')
  const [failed, setFailed] = useState(false)
  const liveLayerRef = useRef<SVGGElement>(null)
  const activeStrokeRef = useRef<ActiveStroke | null>(null)
  const doneButtonRef = useRef<HTMLButtonElement>(null)

  const undo = () => {
    if (!saving) setMarks((current) => current.slice(0, -1))
  }

  const done = async () => {
    if (saving || activeStrokeRef.current) return
    if (marks.length === 0) {
      onExit()
      return
    }
    setSaving(true)
    setFailed(false)
    const edited = await flattenAnnotatedImage(file, picture, marks).catch(() => null)
    if (edited) {
      onSave(edited)
      onExit()
      return
    }
    setSaving(false)
    setFailed(true)
  }

  const handleKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || event.shiftKey || event.altKey) return
    const key = event.key.toLowerCase()
    const mac = isMacPlatform()
    if (key === 'z' && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) {
      event.preventDefault()
      undo()
      return
    }
    if (event.metaKey || event.ctrlKey) return
    const next = TOOLS.find((t) => t.key === key)
    if (next) setTool(next.tool)
  })
  // Listens for the keys anywhere in the editor and moves focus to Done so Enter saves.
  useEffect(() => {
    doneButtonRef.current?.focus({ preventScroll: true })
    const onKeyDown = (event: globalThis.KeyboardEvent) => handleKey(event)
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const toViewPoint = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const scale = size.width / rect.width
    return {
      x: Math.round((event.clientX - rect.left) * scale * 10) / 10,
      y: Math.round((event.clientY - rect.top) * scale * 10) / 10,
      scale,
    }
  }

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    const layer = liveLayerRef.current
    if (event.button !== 0 || saving || activeStrokeRef.current || !layer) return
    doneButtonRef.current?.focus({ preventScroll: true })
    event.preventDefault()
    const { x, y, scale } = toViewPoint(event)
    event.currentTarget.setPointerCapture?.(event.pointerId)
    const color = inkColour(0)
    const width = STROKE_SCREEN_WIDTH * scale
    const group = document.createElementNS(SVG_NS, 'g')
    group.setAttribute('stroke', color)
    group.setAttribute('stroke-width', String(width))
    const path = group.appendChild(document.createElementNS(SVG_NS, 'path'))
    layer.appendChild(group)
    activeStrokeRef.current = {
      kind: tool,
      pointerId: event.pointerId,
      color,
      width,
      geometry: startStroke({ x, y }),
      closedPaths: [],
      group,
      path,
    }
  }

  // Strokes paint straight into the SVG on pointer input, so drawing never re-renders React.
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current
    if (!active || active.pointerId !== event.pointerId) return
    const { x, y } = toViewPoint(event)
    if (active.kind === 'arrow') {
      const path = arrowPath(active.geometry.points[0] as Point, { x, y }, active.width, size)
      active.path.setAttribute('d', path ?? '')
      return
    }
    const closedPath = addStrokePoint(active.geometry, { x, y })
    if (closedPath) {
      active.path.setAttribute('d', closedPath)
      active.closedPaths.push(closedPath)
      active.path = active.group.appendChild(document.createElementNS(SVG_NS, 'path'))
    }
    active.path.setAttribute('d', openStrokePath(active.geometry))
  }

  const finishStroke = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current
    if (!active || active.pointerId !== event.pointerId) return
    activeStrokeRef.current = null
    active.group.remove()
    const path =
      active.kind === 'arrow'
        ? event.type === 'pointerup' &&
          arrowPath(active.geometry.points[0] as Point, toViewPoint(event), active.width, size)
        : active.geometry.points.length >= 2 && [...active.closedPaths, openStrokePath(active.geometry)].join(' ')
    if (!path) return
    const { color, width } = active
    setMarks((current) => [...current, { id: (current.at(-1)?.id ?? 0) + 1, color, width, path }])
  }

  return (
    <>
      <svg
        viewBox={`0 0 ${size.width} ${size.height}`}
        preserveAspectRatio="none"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-label={`Draw on ${file.name}`}
        role="img"
        data-testid="draw-surface"
        className="absolute inset-0 size-full touch-none cursor-crosshair rounded-card"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
        onLostPointerCapture={finishStroke}
      >
        {marks.map((mark) => (
          <path key={mark.id} d={mark.path} stroke={mark.color} strokeWidth={mark.width} />
        ))}
        <g ref={liveLayerRef} />
      </svg>
      {/* Floats above the image and takes no layout space. */}
      <div className="absolute bottom-full left-1/2 mb-2 flex w-max max-w-[calc(100vw-1rem)] -translate-x-1/2 justify-center rounded-card border border-line bg-surface p-1 text-text shadow-lg">
        <div role="toolbar" aria-label="Drawing tools" className="flex items-center gap-1">
          <Button variant="ghost" className={TOOL_CLASS} onClick={onExit} disabled={saving}>
            <IconClose width={18} height={18} />
            <span>Cancel</span>
          </Button>
          {TOOLS.map(({ tool: t, label, Icon }) => (
            <Button
              key={t}
              variant="ghost"
              className={cn(TOOL_CLASS, tool === t && 'bg-surface-2 text-accent-text')}
              aria-pressed={tool === t}
              onClick={() => setTool(t)}
            >
              <Icon width={18} height={18} />
              <span>{label}</span>
            </Button>
          ))}
          <Button variant="ghost" className={TOOL_CLASS} onClick={undo} disabled={marks.length === 0 || saving}>
            <IconUndo width={18} height={18} />
            <span>Undo</span>
          </Button>
          <Button ref={doneButtonRef} onClick={() => void done()} disabled={saving}>
            Done
          </Button>
        </div>
        {failed ? (
          // over the picture, not in the bar: the bar would grow off the top of the window
          <p
            role="alert"
            className="absolute top-full mt-3 w-64 rounded-card border border-line bg-surface p-2 text-center text-xs text-danger"
          >
            The drawing could not be saved. Try again, or Cancel to keep the picture as it was.
          </p>
        ) : null}
      </div>
    </>
  )
}
