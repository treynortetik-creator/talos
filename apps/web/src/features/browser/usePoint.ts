import { type BrowserPartT, b64urlDecode, clipUnits } from '@talos-app/protocol'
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

export async function cutout(
  jpeg: string,
  part: BrowserPartT,
  url: string,
  title: string,
  width: number,
  height: number,
) {
  const { x, y, w, h, role, words } = part
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error()
  const image = await createImageBitmap(new Blob([b64urlDecode(jpeg) as BlobPart], { type: 'image/jpeg' }))
  try {
    // In the picture's own pixels, which can be finer than the view's (a phone). Rounded inward: nothing from beside the part.
    const sx = image.width / width
    const sy = image.height / height
    const left = Math.ceil(x * sx)
    const top = Math.ceil(y * sy)
    canvas.width = Math.max(1, Math.floor((x + w) * sx) - left)
    canvas.height = Math.max(1, Math.floor((y + h) * sy) - top)
    ctx.drawImage(image, -left, -top)
  } finally {
    image.close()
  }
  const crop = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92))
  if (!crop?.size) throw new Error()
  const address = new URL(url)
  address.username = address.password = ''
  // Keep only a slash-led route for pages that put their path after a hash or question mark.
  const path = /^(?:#!?|\?)\/(?!\/)[^?#&=;]*/
  const route = path.exec(address.hash) ?? path.exec(address.search)
  address.search = address.hash = ''
  const link = address.href + (route?.[0] ?? '')
  const name = `Part of ${address.hostname.slice(0, 180)}.jpg`
  const file = new File([crop], name, { type: 'image/jpeg' })
  browserPictures.set(file, {
    title: clipUnits(
      title.replaceAll(url, () => link),
      300,
    ),
    ...(link.length <= 2000 ? { url: link } : {}),
    text: `Selected ${role} at (${x}, ${y}), ${w} × ${h} in a ${width} × ${height} picture.\n${words}${link.length > 2000 ? `\n${link}` : ''}`,
  })
  return file
}

export function usePoint(session: BrowserSession, canvas: RefObject<HTMLCanvasElement | null>, enabled: boolean) {
  const client = useTalosClient()
  const navigate = useNavigate()
  const still = useRef<HTMLCanvasElement>(null)
  const [frozen, setFrozen] = useState<BrowserSession['picture'] & { w: number; h: number }>()
  const [active, setActive] = useState(false)
  const [retry, setRetry] = useState(false)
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
    setActive(false)
    setRetry(false)
  }, [clear])
  // Block input immediately, then freeze the first picture drawn after the pointer left.
  useLayoutEffect(() => {
    if (!active || frozen || retry || !enabled) return
    const request = ++nextRequest
    let raf = 0
    // A late or failed reply must never turn a selection into a click on the page.
    const failed = () => {
      setHint(BROWSER_WORDS.retryPoint)
      setRetry(true)
    }
    const timeout = setTimeout(failed, 4000)
    const freeze = (ready: number) => {
      const frame = still.current
      const live = canvas.current
      const ctx = frame?.getContext('2d')
      if (!frame || !live || !ctx) return failed()
      if (session.picture.seq < ready) {
        raf = requestAnimationFrame(() => freeze(ready))
        return
      }
      frame.width = live.width
      frame.height = live.height
      ctx.drawImage(live, 0, 0)
      setFrozen({ ...session.picture, w: live.width, h: live.height })
    }
    const off = client.onFrame('browser.tabs', (f) => {
      if (f.view_id !== session.id || f.point?.request !== request) return
      if (f.point.ready) freeze(f.point.ready)
      else failed()
    })
    if (!session.act({ type: 'point', prepare: true, request, seq: session.picture.seq, x: 0, y: 0 })) failed()
    return () => {
      clearTimeout(timeout)
      cancelAnimationFrame(raf)
      off()
    }
  }, [active, canvas, client, enabled, frozen, retry, session])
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
    if (take && retry) {
      setHint('')
      setRetry(false)
      return
    }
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
      if (take) {
        setHint(changed ? BROWSER_WORDS.changedPart : BROWSER_WORDS.noPart)
        if (changed) setFrozen(undefined)
      }
    }
    const ask = () => {
      const { tab, url } = session.picture
      if (tab !== frozen.tab || url !== frozen.url) return fail(true)
      if (!session.act({ type: 'point', x, y, seq: frozen.seq, request, ...(take ? { take: true as const } : {}) }))
        fail()
    }
    const timer = take ? undefined : setTimeout(ask, 45)
    const timeout = setTimeout(fail, 4000)
    let cancelled = false
    const off = client.onFrame('browser.tabs', async (f) => {
      if (cancelled || f.view_id !== session.id || f.point?.request !== request) return
      off()
      const p = f.point.part
      const now = session.picture
      if (now.tab !== frozen.tab || now.url !== frozen.url) return fail(true)
      if (!p || !inside(p, pos) || p.x + p.w > frozen.w || p.y + p.h > frozen.h) return fail(f.point.moved)
      try {
        if (take && part && inside(part, pos) && (part.x !== p.x || part.y !== p.y || part.w !== p.w || part.h !== p.h))
          return fail(true)
        setPart(p)
        if (!take) return clearTimeout(timeout)
        const thread = captureThread(client, null)
        if (!thread || !f.point.jpeg) return fail()
        const file = await cutout(f.point.jpeg, p, frozen.url, frozen.title, frozen.w, frozen.h)
        if (cancelled) return
        const live = canvas.current
        const { tab, url } = session.picture
        if (tab !== frozen.tab || url !== frozen.url || live?.width !== frozen.w || live.height !== frozen.h)
          return fail(true)
        if (reset !== composerResets() || captureThread(client, null) !== thread) return stop()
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
      if (canvas.current && enabled) setActive(true)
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
