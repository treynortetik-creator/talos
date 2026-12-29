// The page gets no pointer event. Run a fixed hit test in an isolated world so the page cannot replace the
// DOM methods. Only the view and point details are arguments. No values, attributes or markup come back.
import { BrowserPart, type BrowserPartT } from '@talos-app/protocol'
import type { Cdp } from './cdp.ts'
import { type Geometry, toCss } from './input.ts'

export const HIT_TEST = String.raw`function(x, y, url, w, h, deviceWidth, deviceHeight, offsetTop, take) {
  if (location.href !== url || !/^https?:$/.test(location.protocol)) return
  const hit = document.elementFromPoint(x, y)
  const field = 'input,textarea,select,[contenteditable],[autocomplete],iframe,object,embed,' +
    '[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i],[role~="spinbutton" i]'
  if (!hit || hit.closest(field) || hit.isContentEditable) return
  const el = hit.closest('button,a[href],[role=button],[role=link]') || hit
  if (el === document.body || el === document.documentElement || el.shadowRoot) return
  const visible = node => node.checkVisibility({opacityProperty:true, visibilityProperty:true})
  if (!visible(el)) return
  const box = el.getBoundingClientRect()
  const sx = w / deviceWidth, sy = h / deviceHeight
  const left = Math.max(0, Math.floor(box.left * sx))
  const top = Math.max(0, Math.floor((box.top + offsetTop) * sy))
  const right = Math.min(w, Math.ceil(box.right * sx))
  const bottom = Math.min(h, Math.ceil((box.bottom + offsetTop) * sy))
  // A field or component can sit over the cutout even when it belongs to a different subtree.
  if (el.getElementsByTagName('*').length > 1000) return
  let boxes = 1000, remaining = 30000
  const roots = [document]
  for (const root of roots) {
    const nodes = root.querySelectorAll('*')
    remaining -= nodes.length
    if (remaining < 0) return
    for (const node of nodes) {
      // A shadow child can extend outside its host, even when the host has no box.
      if (node.shadowRoot) roots.push(node.shadowRoot)
      else if (root === document && !node.matches(field)) {
        if (!node.localName.includes('-') && !node.hasAttribute('is')) continue
        if (node !== el && node.contains(el)) continue
      }
      if (el.contains(node) || node.contains(el) || --boxes < 0) return
      const r = node.getBoundingClientRect()
      if (r.width && r.height && r.left * sx < right && r.right * sx > left &&
          (r.top + offsetTop) * sy < bottom && (r.bottom + offsetTop) * sy > top) return
    }
  }
  const role = el.matches('button,[role=button]') ? 'button' : el.matches('a[href],[role=link]') ? 'link'
    : el.matches('h1,h2,h3,h4,h5,h6,[role=heading]') ? 'heading' : el.matches('img,[role=img]') ? 'image' : 'text'
  const part = {x:left, y:top, w:right-left, h:bottom-top, role, words:''}
  if (!take) return part
  // A label is made only from visible letters inside the cutout. Skip clipped and covered characters.
  const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let words = '', budget = 800
  for (let node; budget-- > 0 && words.length < 400 && (node = nodes.nextNode());) {
    const parent = node.parentElement
    if (!parent || !visible(parent) || parent.closest('script,style,noscript,template')) continue
    const style = getComputedStyle(parent)
    const ink = style.webkitTextFillColor
    if (parseFloat(style.fontSize) < 6 || style.webkitTextSecurity !== 'none' ||
        !ink.startsWith('rgb(') || !['none','uppercase','lowercase'].includes(style.textTransform)) continue
    let hidden = false
    for (let up = parent; up; up = up.parentElement) {
      const s = getComputedStyle(up)
      if (+s.opacity < 0.5 || s.filter !== 'none' || s.maskImage !== 'none' || s.backgroundColor === ink) {
        hidden = true
        break
      }
    }
    if (hidden) continue
    for (let i = 0; i < node.length && budget-- > 0 && words.length < 400; i++) {
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const r = range.getBoundingClientRect()
      if (r.width && r.height && r.left * sx >= left && r.right * sx <= right &&
          (r.top + offsetTop) * sy >= top && (r.bottom + offsetTop) * sy <= bottom &&
          document.elementFromPoint(r.left + r.width/2, r.top + r.height/2) === parent) {
        const letter = node.data[i]
        words += style.textTransform === 'uppercase' ? letter.toUpperCase()
          : style.textTransform === 'lowercase' ? letter.toLowerCase() : letter
      } else words += ' '
    }
    words += ' '
  }
  part.words = words.replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,400).toWellFormed()
  return part
}`

export async function pointAt(
  cdp: Cdp,
  session: string,
  g: Geometry,
  url: string,
  x: number,
  y: number,
  take: boolean,
): Promise<BrowserPartT | undefined> {
  if (x >= g.w || y >= g.h || !/^https?:\/\//.test(url)) return
  const at = toCss(g, x, y)
  const { executionContextId } = await cdp.send<{ executionContextId: number }>(
    'Page.createIsolatedWorld',
    { frameId: g.tabId, worldName: 'browser-point' },
    session,
    1500,
  )
  if (!Number.isInteger(executionContextId)) return
  const { result } = await cdp.send<{ result: { value?: unknown } }>(
    'Runtime.callFunctionOn',
    {
      executionContextId,
      functionDeclaration: HIT_TEST,
      returnByValue: true,
      silent: true,
      arguments: [at.x, at.y, url, g.w, g.h, g.deviceWidth, g.deviceHeight, g.offsetTop, take].map((value) => ({
        value,
      })),
    },
    session,
    1500,
  )
  return BrowserPart.safeParse(result.value).data
}
