// The page cannot replace DOM methods in this isolated world. Keep the element itself here
// across the screenshot so even a replacement with identical bounds fails the second check.
import { BROWSER_JPEG_MAX_BYTES, BrowserPart, type BrowserPartT } from '@talos-app/protocol'
import type { Cdp } from './cdp.ts'
import { type Geometry, toCss } from './input.ts'

export const HIT_TEST = String.raw`function(x, y, url, w, h, deviceWidth, deviceHeight, offsetTop, take, verify, ...closedRoots) {
  if (location.href !== url || !/^https?:$/.test(location.protocol)) return
  const prior = globalThis.__pickedPart
  if (verify) {
    delete globalThis.__pickedPart
    if (!prior) return {moved:true}
    if (prior.width !== globalThis.innerWidth || prior.height !== globalThis.innerHeight) return
    // Follow a press near the edge, but still require the same element at that spot.
    const now = prior.element.getBoundingClientRect()
    x = now.left + (x - prior.box.left) * now.width / prior.box.width
    y = now.top + (y - prior.box.top) * now.height / prior.box.height
  }
  const hit = document.elementFromPoint(x, y)
  const buttonInput = 'input[type="button" i],input[type="submit" i]'
  const field = 'input:not([type="button" i],[type="submit" i]),textarea,select,[contenteditable],[autocomplete],iframe,frame,fencedframe,object,embed,' +
    '[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i],[role~="spinbutton" i]'
  if (!hit) return verify ? {moved:true} : undefined
  if (hit.closest(field) || hit.isContentEditable) return
  const action = 'button,a[href],[role=button],[role=link]'
  const link = hit.closest(action)
  const containsBox = (outer, inner) => outer.left <= inner.left && outer.right >= inner.right &&
    outer.top <= inner.top && outer.bottom >= inner.bottom
  let el = hit
  if (link && (link === hit || containsBox(link.getBoundingClientRect(), hit.getBoundingClientRect()))) el = link
  // At the join of two inline runs, either run can win the hit by a fraction of a pixel.
  if (!link) {
    const before = document.elementFromPoint(x - 1, y), after = document.elementFromPoint(x + 1, y)
    if (before && after && before !== after) {
      let common = before
      while (common && !common.contains(after)) common = common.parentElement
      if (common && (common.contains(hit) || hit.contains(common)) &&
          common.matches('h1,h2,h3,h4,h5,h6,[role=heading],p,[role=paragraph],' + action)) el = common
    }
  }
  if (verify && prior.element !== el) return {moved:true}
  if (el === document.body || el === document.documentElement || el.shadowRoot) return
  const visible = node => node.checkVisibility({opacityProperty:true, visibilityProperty:true})
  if (!visible(el)) return verify ? {moved:true} : undefined
  const box = el.getBoundingClientRect()
  const sx = w / deviceWidth, sy = h / deviceHeight
  const l = Math.max(0, Math.floor(box.left)), t = Math.max(0, Math.floor(box.top))
  const r = Math.min(deviceWidth, Math.ceil(box.right)), b = Math.min(deviceHeight - offsetTop, Math.ceil(box.bottom))
  const left = Math.floor(l * sx), top = Math.floor((t + offsetTop) * sy)
  const right = Math.min(w, Math.ceil(r * sx)), bottom = Math.min(h, Math.ceil((b + offsetTop) * sy))
  const first = verify ? prior : {left, top, right, bottom, box}
  if (verify) {
    const dx = box.left - first.box.left + (box.width - first.box.width) / 2
    const dy = box.top - first.box.top + (box.height - first.box.height) / 2
    if (scrollX !== prior.scrollX || scrollY !== prior.scrollY || Math.hypot(dx, dy) > 16 ||
        Math.abs(box.width - first.box.width) > first.box.width / 3 ||
        Math.abs(box.height - first.box.height) > first.box.height / 3) return {moved:true}
  }
  const minX = Math.min(first.left, left), minY = Math.min(first.top, top)
  const maxX = Math.max(first.right, right), maxY = Math.max(first.bottom, bottom)
  // A field or component can sit over the cutout even when it belongs to a different subtree.
  if (el.getElementsByTagName('*').length > 1000) return
  const closed = new Set(closedRoots.map(root => root.host))
  let boxes = 10000, remaining = 100000
  const overlaps = r => --boxes < 0 || (r.width && r.height && r.left * sx < maxX && r.right * sx > minX &&
    (r.top + offsetTop) * sy < maxY && (r.bottom + offsetTop) * sy > minY)
  // Text can spill past every element box, or sit directly in a shadow root.
  const range = document.createRange()
  const spills = node => {
    range.selectNodeContents(node)
    for (const rect of range.getClientRects()) if (overlaps(rect)) return true
    return false
  }
  const roots = [document, ...closedRoots]
  for (const root of roots) {
    const nodes = root.querySelectorAll('*')
    remaining -= nodes.length
    if (remaining < 0 || (root !== document && spills(root))) return
    for (const node of nodes) {
      // A shadow child can extend outside its host, even when the host has no box.
      if (node.shadowRoot) roots.push(node.shadowRoot)
      const sensitive = closed.has(node) || node.matches(field)
      if (root === document && !node.shadowRoot && !sensitive) continue
      if ((link || el).contains(node) || node.contains(el) || overlaps(node.getBoundingClientRect())) return
      if (sensitive) {
        for (const child of node.getElementsByTagName('*')) if (overlaps(child.getBoundingClientRect())) return
        if (spills(node)) return
      }
    }
  }
  const role = el.matches('button,[role=button],' + buttonInput) ? 'button' : el.matches('a[href],[role=link]') ? 'link'
    : el.matches('h1,h2,h3,h4,h5,h6,[role=heading]') ? 'heading' : el.matches('img,[role=img]') ? 'image' : 'text'
  const part = verify ? prior.part : {x:left, y:top, w:right-left, h:bottom-top, role, words:''}
  if (!take) return part
  if (!verify) {
    globalThis.__pickedPart = {...first, element:el, part, scrollX, scrollY, width:globalThis.innerWidth, height:globalThis.innerHeight}
    return {part}
  }
  // Prefer visible letters inside the cutout. Skip clipped and covered characters.
  const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const textTop = Math.max(first.box.top, box.top, 0)
  const textBottom = Math.min(first.box.bottom, box.bottom, deviceHeight - offsetTop)
  let words = '', budget = 800
  for (let node; budget-- > 0 && words.length < 400 && (node = nodes.nextNode());) {
    const parent = node.parentElement
    if (!parent || !visible(parent) || parent.closest('script,style,noscript,template')) continue
    const style = getComputedStyle(parent)
    const ink = style.webkitTextFillColor
    if (parseFloat(style.fontSize) < 6 || style.webkitTextSecurity !== 'none' ||
        !ink.startsWith('rgb(') || !['none','uppercase','lowercase'].includes(style.textTransform)) continue
    let hidden = false, behind = true
    for (let up = parent; up; up = up.parentElement) {
      const s = getComputedStyle(up)
      if (+s.opacity < 0.5 || s.filter !== 'none' || s.maskImage !== 'none' || (behind && s.backgroundColor === ink)) {
        hidden = true
        break
      }
      // A solid fill covers outer colors. Masks, filters and opacity still apply.
      if (s.backgroundImage === 'none' && s.backgroundColor.startsWith('rgb(')) behind = false
    }
    if (hidden) continue
    for (let i = 0; i < node.length && budget-- > 0 && words.length < 400; i++) {
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const r = range.getBoundingClientRect()
      const middle = r.top + r.height / 2
      if (r.width && r.height && r.left >= first.box.left && r.right <= first.box.right &&
          middle >= textTop && middle < textBottom &&
          Math.min(r.bottom, textBottom) - Math.max(r.top, textTop) >= 0.6 * r.height &&
          r.left * sx >= left && r.right * sx <= right &&
          document.elementFromPoint(r.left + r.width/2, middle) === parent) {
        const letter = node.data[i]
        words += style.textTransform === 'uppercase' ? letter.toUpperCase()
          : style.textTransform === 'lowercase' ? letter.toLowerCase() : letter
      } else words += ' '
    }
    words += ' '
  }
  if (!words.replace(/[\s\p{Cc}\p{Cf}]+/gu,'') && containsBox(first.box, box)) {
    words = el.getAttribute('aria-label')?.trim() || (el.matches(buttonInput) && el.getAttribute('value')?.trim()) ||
      el.getAttribute('alt')?.trim() || link?.getAttribute('aria-label')?.trim() || link?.getAttribute('alt')?.trim() ||
      el.getAttribute('title')?.trim() || ''
  }
  part.words = words.replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,400).toWellFormed()
  return {part}
}`

/** The width and height in a JPEG's frame header, or null when there is none to read. */
export function jpegSize(b: Uint8Array): { w: number; h: number } | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null
  let i = 2
  while (i + 8 < b.length) {
    if (b[i] !== 0xff) return null
    const m = b[i + 1] as number
    if (m === 0xff) i += 1
    else if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) i += 2
    else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const h = ((b[i + 5] as number) << 8) | (b[i + 6] as number)
      const w = ((b[i + 7] as number) << 8) | (b[i + 8] as number)
      return w > 0 && h > 0 ? { w, h } : null
    } else i += 2 + (((b[i + 2] as number) << 8) | (b[i + 3] as number))
  }
  return null
}

type PickResult = { part?: BrowserPartT; jpeg?: string; moved?: true }
type Hit = {
  part?: unknown
  moved?: true
}

type DomNode = {
  nodeType: number
  nodeValue: string
  attributes?: string[]
  backendNodeId: number
  childNodeCount?: number
  children?: DomNode[]
  shadowRoots?: DomNode[]
  shadowRootType?: 'closed' | 'open' | 'user-agent'
}

// Describe the document without subscribing to DOM updates. Frame documents stay out of
// this world: the hit test refuses the frame element itself, regardless of its process.
async function closedRoots(cdp: Cdp, session: string, executionContextId: number, objectGroup: string) {
  const { result } = await cdp.send<{ result: { objectId?: string } }>(
    'Runtime.evaluate',
    { expression: 'document', contextId: executionContextId, objectGroup, silent: true },
    session,
    1500,
  )
  if (!result.objectId) return
  const { node } = await cdp.send<{ node: DomNode }>(
    'DOM.describeNode',
    { objectId: result.objectId, depth: -1, pierce: true },
    session,
    1500,
  )
  if (node.nodeType !== 9 || !node.children?.length) return
  const pending = [node]
  const ids: number[] = []
  let characters = 16 * 1024 * 1024
  for (const current of pending) {
    characters -= current.nodeValue.length
    for (const attr of current.attributes ?? []) characters -= attr.length
    const children = current.children ?? []
    if (current.childNodeCount !== undefined && current.childNodeCount !== children.length) return
    if (characters < 0 || pending.length + children.length > 100_000) return
    for (const child of children) pending.push(child)
    for (const root of current.shadowRoots ?? []) {
      if (root.shadowRootType === 'closed') {
        if (!Number.isInteger(root.backendNodeId) || ids.length >= 256) return
        ids.push(root.backendNodeId)
        pending.push(root)
      } else if (root.shadowRootType === 'open') pending.push(root)
      else if (root.shadowRootType !== 'user-agent') return
    }
  }
  return Promise.all(
    ids.map(async (backendNodeId) => {
      const { object } = await cdp.send<{ object: { objectId?: string } }>(
        'DOM.resolveNode',
        { backendNodeId, executionContextId, objectGroup },
        session,
        1500,
      )
      if (!object.objectId) throw new Error('Missing shadow root')
      return { objectId: object.objectId }
    }),
  )
}

export async function pointAt(
  cdp: Cdp,
  session: string,
  g: Geometry,
  url: string,
  x: number,
  y: number,
  take: boolean,
): Promise<PickResult | undefined> {
  if (x >= g.w || y >= g.h || !/^https?:\/\//.test(url)) return
  const at = toCss(g, x, y)
  const { executionContextId } = await cdp.send<{ executionContextId: number }>(
    'Page.createIsolatedWorld',
    { frameId: g.tabId, worldName: `browser-point-${session}` },
    session,
    1500,
  )
  if (!Number.isInteger(executionContextId)) return
  async function hit(verify: boolean) {
    const objectGroup = `point-${executionContextId}`
    try {
      const roots = await closedRoots(cdp, session, executionContextId, objectGroup)
      if (!roots) return
      const values = [at.x, at.y, url, g.w, g.h, g.deviceWidth, g.deviceHeight, g.offsetTop, take, verify]
      const { result } = await cdp.send<{ result: { value?: Hit } }>(
        'Runtime.callFunctionOn',
        {
          executionContextId,
          functionDeclaration: HIT_TEST,
          returnByValue: true,
          silent: true,
          arguments: [...values.map((value) => ({ value })), ...roots],
        },
        session,
        1500,
      )
      return result.value
    } finally {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup }, session, 1500)
    }
  }
  const first = await hit(false)
  const part = BrowserPart.safeParse(take ? first?.part : first).data
  if (!part || x < part.x || y < part.y || x >= part.x + part.w || y >= part.y + part.h) return
  if (!take) return { part }
  // Clipping during capture can resize the page and replace the selected element.
  for (const quality of [85, 55, 25]) {
    const { data } = await cdp.send<{ data: string }>(
      'Page.captureScreenshot',
      { format: 'jpeg', quality, captureBeyondViewport: false, fromSurface: true },
      session,
      1500,
    )
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length > BROWSER_JPEG_MAX_BYTES) continue
    const size = jpegSize(bytes)
    if (size?.w !== g.deviceWidth || size.h !== g.deviceHeight) return
    const second = await hit(true)
    if (second?.moved) return { moved: true }
    const checked = BrowserPart.safeParse(second?.part).data
    if (!checked) return
    if (checked.x !== part.x || checked.y !== part.y || checked.w !== part.w || checked.h !== part.h)
      return { moved: true }
    return { part: checked, jpeg: bytes.toString('base64url') }
  }
}
