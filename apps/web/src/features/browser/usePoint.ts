import { type BrowserPartT, clipUnits } from '@talos-app/protocol'
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalosClient } from '../../lib/client.ts'
import { browserPictures, composerResets, useComposerStore } from '../composer/composerStore.ts'
import { captureThread } from '../native/capture.ts'
import type { BrowserSession } from './session.ts'
import { BROWSER_WORDS } from './words.ts'

type Position = { x: number; y: number }
let nextRequest = 0
const inside = (p: BrowserPartT, { x, y }: Position) => x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h

// Compare only the part being sent. A video elsewhere on the page may change every picture.
function matches(still: HTMLCanvasElement, live: HTMLCanvasElement, { x, y, w, h }: BrowserPartT) {
  if (still.width !== live.width || still.height !== live.height) return false
  const pixels = (el: HTMLCanvasElement) => el.getContext('2d')?.getImageData(x, y, w, h).data
  const a = pixels(still)
  const b = pixels(live)
  if (!a || !b) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function crop(canvas: HTMLCanvasElement, part: BrowserPartT, url: string, title: string): Promise<File | null> {
  const { x, y, w, h, role, words } = part
  const out = document.createElement('canvas')
  out.width = w
  out.height = h
  const ctx = out.getContext('2d')
  if (!ctx) return Promise.resolve(null)
  ctx.drawImage(canvas, x, y, w, h, 0, 0, w, h)
  const { width, height } = canvas
  const address = new URL(url)
  address.username = address.password = ''
  // Keep only a slash-led route for pages that put their path after a hash or question mark.
  const path = /^(?:#!?|\?)\/(?!\/)[^?#&=;]*/
  const route = path.exec(address.hash) ?? path.exec(address.search)
  address.search = address.hash = ''
  const link = address.href + (route?.[0] ?? '')
  const name = `Part of ${address.hostname.slice(0, 180)}.png`
  return new Promise((resolve) =>
    out.toBlob((blob) => {
      if (!blob) return resolve(null)
      const file = new File([blob], name, { type: blob.type })
      browserPictures.set(file, {
        title: clipUnits(
          title.replaceAll(url, () => link),
          300,
        ),
        ...(link.length <= 2000 ? { url: link } : {}),
        text: `Selected ${role} at (${x}, ${y}), ${w} × ${h} in a ${width} × ${height} picture.\n${words}${link.length > 2000 ? `\n${link}` : ''}`,
      })
      resolve(file)
    }, 'image/png'),
  )
}

export function usePoint(session: BrowserSession, canvas: RefObject<HTMLCanvasElement | null>, enabled: boolean) {
  const client = useTalosClient()
  const navigate = useNavigate()
  const still = useRef<HTMLCanvasElement>(null)
  const [frozen, setFrozen] = useState<BrowserSession['picture'] & { w: number; h: number }>()
  const active = !!frozen
  const [part, setPart] = useState<BrowserPartT>()
  const [hint, setHint] = useState('')
  const pending = useRef<() => void>(() => {})
  const busy = useRef(false)
  const clear = useCallback(() => {
    pending.current()
    pending.current = () => {}
    busy.current = false
    setPart(undefined)
  }, [])
  const stop = useCallback(() => {
    clear()
    setHint('')
    setFrozen(undefined)
  }, [clear])
  // The stream keeps drawing and returning credit behind the still picture.
  useLayoutEffect(() => {
    if (!frozen) return
    const frame = still.current
    const live = canvas.current
    const ctx = frame?.getContext('2d')
    if (!frame || !live || !ctx || session.picture.seq !== frozen.seq) return stop()
    frame.width = frozen.w
    frame.height = frozen.h
    ctx.drawImage(live, 0, 0)
  }, [canvas, frozen, session, stop])
  useEffect(() => {
    if (!active) return
    if (!enabled) return stop()
    const cancelPoint = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      stop()
    }
    window.addEventListener('keydown', cancelPoint, true)
    return () => {
      window.removeEventListener('keydown', cancelPoint, true)
      pending.current()
      busy.current = false
    }
  }, [active, enabled, stop])
  const point = (pos: Position | null, take: boolean) => {
    if (!frozen || busy.current) return
    if (!take && part && pos && inside(part, pos)) pending.current()
    else clear()
    if (!pos) return
    const { x, y } = pos
    const request = ++nextRequest
    const reset = composerResets()
    if (take) setHint('')
    busy.current = take
    const fail = (changed = false) => {
      clear()
      if (take) setHint(changed ? BROWSER_WORDS.changedPart : BROWSER_WORDS.noPart)
    }
    const ask = () => {
      const { seq, tab, url } = session.picture
      if (tab !== frozen.tab || url !== frozen.url) return fail(true)
      if (!session.act({ type: 'point', x, y, seq, request, ...(take ? { take: true as const } : {}) })) fail()
    }
    const timer = take ? undefined : setTimeout(ask, 45)
    const timeout = setTimeout(fail, 4000)
    let cancelled = false
    const off = client.onFrame('browser.tabs', async (f) => {
      if (cancelled || f.view_id !== session.id || f.point?.request !== request) return
      off()
      const p = f.point.part
      const el = still.current
      const live = canvas.current
      const latest = session.receivedSeq
      if (!el || !live || !p || !inside(p, pos) || p.x + p.w > el.width || p.y + p.h > el.height)
        return fail(latest !== frozen.seq)
      try {
        // A frame sent before the answer may still be decoding.
        while (!cancelled && session.picture.seq < latest)
          await new Promise<number>((resolve) => requestAnimationFrame(resolve))
        if (cancelled) return
        const now = session.picture
        if (
          take &&
          part &&
          inside(part, pos) &&
          (part.role !== p.role || part.x !== p.x || part.y !== p.y || part.w !== p.w || part.h !== p.h)
        )
          return fail(true)
        if (now.tab !== frozen.tab || now.url !== frozen.url || (now.seq !== frozen.seq && !matches(el, live, p)))
          return fail(true)
        setPart(p)
        if (!take) return clearTimeout(timeout)
        const thread = captureThread(client, null)
        if (!thread) return fail()
        const file = await crop(el, p, frozen.url, frozen.title)
        if (cancelled) return
        if (reset !== composerResets() || captureThread(client, null) !== thread) return stop()
        if (!file) return fail()
        stop()
        useComposerStore.getState().dropFiles(thread, [file], { focus: true })
        const path = `/t/${encodeURIComponent(thread)}`
        if (location.pathname !== path) navigate(path)
      } catch {
        if (!cancelled) fail()
      }
    })
    pending.current = () => {
      cancelled = true
      off()
      clearTimeout(timer)
      clearTimeout(timeout)
    }
    if (take) ask()
  }
  return {
    toggle: () => {
      if (active) return stop()
      const el = canvas.current
      const picture = session.picture
      if (el && enabled) setFrozen({ ...picture, w: el.width, h: el.height })
    },
    frozen,
    still,
    active,
    part,
    hint,
    point,
    stop,
  }
}
