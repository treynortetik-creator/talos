// What a panel on the jar shows, as plain data: a list of boxes and lines of text in the coordinates of a screen, drawn onto a
// canvas on demand and thrown away after the switch. Nothing here keeps an image of anything, and nothing needs a GL context.
//
// A panel the owner is leaving or arriving at is the real screen: `readLayout` (layoutRead.ts) reads where the page really put
// every box and line of text, so the drawing matches it. Where the real screen is not there to read (not rendered yet), the
// fallback lays out the recent messages itself from the store (`rowsDraw`). Every other panel is the thread's name only.
import type { MessageT } from '@talos-app/protocol'

export type DrawOp =
  | { k: 'fill'; x: number; y: number; w: number; h: number; r: number; color: string; a: number }
  | { k: 'stroke'; x: number; y: number; w: number; h: number; r: number; width: number; color: string; a: number }
  | {
      k: 'img'
      el: CanvasImageSource
      x: number
      y: number
      w: number
      h: number
      r: number
      a: number
      clip?: { x: number; y: number; w: number; h: number; r: number }
    }
  | { k: 'text'; text: string; x: number; y: number; w: number; font: string; color: string; ls: string; a: number }

/** `ops` are in a space `w` by `h` (a screen's CSS pixels). */
export interface PanelDraw {
  w: number
  h: number
  ops: DrawOp[]
  /** Pictures still being decoded (icons turned into images); paint after this settles. */
  ready?: Promise<unknown>
}

/** The app's black and cream, from tokens.css (dark values): the panels that are not a real screen use them. */
export const INK = {
  bg: '#141110',
  surface: '#1c1815',
  line: '#3a3128',
  text: '#f3e6cf',
  text2: '#b8a68e',
  accent: '#d9692b',
} as const
export const MONO = "'JetBrains Mono Variable', ui-monospace, monospace"
/** The name-only panels' face (Cinzel Black, a weight of the variable font the app ships). */
export const NAME_FONT = '900 64px "Cinzel Variable", Georgia, serif'

/**
 * The texture for a drawing of a whole screen: the screen's own shape, at up to twice its size in CSS pixels (a phone's panel
 * is shown at about that), and never more than 2048 on a side. A screen that is much taller than wide keeps its text sharp.
 */
export function textureSizeFor(d: { w: number; h: number }): { w: number; h: number } {
  const scale = Math.min(2, 2048 / Math.max(d.w, d.h))
  return { w: Math.round(d.w * scale), h: Math.round(d.h * scale) }
}

/** The size of a panel's texture: the real screens are drawn big, the name-only ones small. */
export const FULL_TEXTURE = { w: 1024, h: 576 }
export const SMALL_TEXTURE = { w: 512, h: 288 }

// ---- the store's messages --------------------------------------------------------------------------------------------

export interface Row {
  who: string
  text: string
}

const KIND_LABEL: Partial<Record<MessageT['kind'], string>> = {
  voice_note: 'voice note',
  file: 'file',
  card: 'card',
  call_record: 'call',
  voice_turn: 'voice',
  app: 'app',
}

/**
 * The last `count` rows to show for a thread, newest last. With a read mark (`readUpto`, the relay's, then this device's) only
 * messages up to it count: a panel never shows what the owner has not read yet. An owner message with no seq yet (still being
 * sent) is the owner's own and shows. Without a read mark (an older relay) everything stored shows.
 */
export function recentRows(
  messages: readonly MessageT[] | undefined,
  readUpto: number | undefined,
  agentName: string,
  count = 6,
): Row[] {
  const rows: Row[] = []
  for (const m of messages ?? []) {
    if (readUpto !== undefined && m.seq !== undefined && m.seq > readUpto) continue
    if (readUpto !== undefined && m.seq === undefined && m.author !== 'owner') continue
    const text = (m.text ?? m.transcript?.text ?? '').trim()
    const label = KIND_LABEL[m.kind]
    if (!text && !label) continue
    rows.push({
      who: m.author === 'owner' ? 'You' : m.author === 'agent' ? agentName : m.author,
      text: text || `(${label})`,
    })
  }
  return rows.slice(-count)
}

// ---- the fallback layout, and the name-only panel --------------------------------------------------------------------

/** Wraps `text` into lines no wider than `max`, by the injected `measure` (a canvas in the browser, a fixed width in a test). */
export function wrap(text: string, max: number, measure: (s: string) => number): string[] {
  const lines: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (line && measure(next) > max) {
        lines.push(line)
        line = word
      } else line = next
    }
    lines.push(line)
  }
  return lines
}

const W = FULL_TEXTURE.w
const H = FULL_TEXTURE.h

/** The panel of a thread with no real screen to read: its title bar and its last few messages, newest at the bottom. */
export function rowsDraw(title: string, rows: readonly Row[], measure: (font: string, s: string) => number): PanelDraw {
  const ops: DrawOp[] = [{ k: 'fill', x: 0, y: 0, w: W, h: H, r: 0, color: INK.bg, a: 1 }]
  const pad = 36
  const barH = 76
  const size = 22
  const lead = 30
  const font = `400 ${size}px ${MONO}`
  const bold = `600 ${size}px ${MONO}`
  ops.push({ k: 'fill', x: 0, y: barH, w: W, h: 2, r: 0, color: INK.line, a: 1 })
  ops.push({
    k: 'text',
    text: clip(title, 34),
    x: pad,
    y: 48,
    w: W - pad * 2,
    font: `600 30px ${MONO}`,
    color: INK.text,
    ls: 'normal',
    a: 1,
  })
  // newest at the bottom: lay the rows out from the bottom up, stop at the title bar, then emit oldest first
  const max = W - pad * 2
  let y = H - pad
  const blocks: DrawOp[][] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i] as Row
    const lines = wrap(row.text, max, (s) => measure(font, s))
    const block = (lines.length + 1) * lead + 14
    if (y - block < barH + 8) break
    y -= block
    const b: DrawOp[] = [
      { k: 'text', text: row.who, x: pad, y: y + lead, w: max, font: bold, color: INK.accent, ls: 'normal', a: 1 },
    ]
    lines.forEach((l, j) => {
      b.push({ k: 'text', text: l, x: pad, y: y + lead * (j + 2), w: max, font, color: INK.text, ls: 'normal', a: 1 })
    })
    blocks.push(b)
  }
  for (const b of blocks.reverse()) ops.push(...b)
  return { w: W, h: H, ops }
}

/** A panel that shows only a thread's name (or nothing, for a panel with no thread on it). */
export function nameOnlyDraw(title: string | null): PanelDraw {
  const w = SMALL_TEXTURE.w
  const h = SMALL_TEXTURE.h
  const ops: DrawOp[] = [
    { k: 'fill', x: 0, y: 0, w, h, r: 0, color: INK.bg, a: 1 },
    { k: 'fill', x: 14, y: 14, w: w - 28, h: 3, r: 0, color: INK.line, a: 1 },
    { k: 'fill', x: 14, y: h - 17, w: w - 28, h: 3, r: 0, color: INK.line, a: 1 },
  ]
  if (title)
    ops.push({
      k: 'text',
      // the display face at its heaviest (Cinzel Black, uppercase, bright), big enough to read on the jar in a wide shot
      text: clip(title, 18).toUpperCase(),
      x: w / 2,
      y: h / 2 + 22,
      w: w - 60,
      font: NAME_FONT,
      color: INK.text,
      ls: 'center',
      a: 1,
    })
  return { w, h, ops }
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

// ---- drawing ---------------------------------------------------------------------------------------------------------

/** Draws `d` onto a canvas context of `tw` by `th` pixels, scaling its space to fit (a screen's shape into a panel's). */
export function paintDraw(ctx: CanvasRenderingContext2D, d: PanelDraw, tw: number, th: number): void {
  ctx.save()
  ctx.scale(tw / d.w, th / d.h)
  ctx.textBaseline = 'alphabetic'
  const c = ctx as CanvasRenderingContext2D & { letterSpacing?: string }
  for (const op of d.ops) {
    ctx.globalAlpha = op.a
    if (op.k === 'stroke') {
      ctx.strokeStyle = op.color
      ctx.lineWidth = op.width
      const inset = op.width / 2
      if (op.r > 0 && typeof ctx.roundRect === 'function') {
        ctx.beginPath()
        ctx.roundRect(
          op.x + inset,
          op.y + inset,
          op.w - op.width,
          op.h - op.width,
          Math.max(0, Math.min(op.r, op.w / 2, op.h / 2) - inset),
        )
        ctx.stroke()
      } else ctx.strokeRect(op.x + inset, op.y + inset, op.w - op.width, op.h - op.width)
    } else if (op.k === 'img') {
      try {
        const round = op.clip ?? (op.r > 0 ? op : null)
        if (round && typeof ctx.roundRect === 'function') {
          ctx.save()
          ctx.beginPath()
          ctx.roundRect(round.x, round.y, round.w, round.h, Math.min(round.r, round.w / 2, round.h / 2))
          ctx.clip()
          ctx.drawImage(op.el, op.x, op.y, op.w, op.h)
          ctx.restore()
        } else ctx.drawImage(op.el, op.x, op.y, op.w, op.h)
      } catch {} // a picture that is not decoded yet is left out
    } else if (op.k === 'fill') {
      ctx.fillStyle = op.color
      if (op.r > 0 && typeof ctx.roundRect === 'function') {
        ctx.beginPath()
        ctx.roundRect(op.x, op.y, op.w, op.h, Math.min(op.r, op.w / 2, op.h / 2))
        ctx.fill()
      } else ctx.fillRect(op.x, op.y, op.w, op.h)
    } else {
      ctx.font = op.font
      ctx.fillStyle = op.color
      ctx.textAlign = op.ls === 'center' ? 'center' : 'left'
      if ('letterSpacing' in c) c.letterSpacing = op.ls === 'center' ? 'normal' : op.ls
      ctx.fillText(op.text, op.x, op.y, op.w)
    }
  }
  ctx.restore()
}
