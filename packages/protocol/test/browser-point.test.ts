import { expect, it } from 'vitest'
import * as protocol from '../src/index.ts'

it('offers pointing through a compatible relay and takes only the visible part', () => {
  const { BROWSER_VIEW_FEATURE: view, BROWSER_POINT_FEATURE: point } = protocol
  const relay = protocol.readyFeaturesFor([], [view], false)
  expect(protocol.helloFeatures([view, point], [])).toEqual([view])
  expect(protocol.helloFeatures([view, point], relay)).toContain(point)
  expect(protocol.readyFeaturesFor([], [], true)).toContain(point)
  const ev = { type: 'point', request: 1, seq: 7, x: 20, y: 10 }
  expect(protocol.BrowserEvent.parse(ev)).toEqual(ev)
  expect(protocol.BrowserEvent.safeParse({ ...ev, prepare: true }).success).toBe(true)
  expect(protocol.BrowserEvent.safeParse({ ...ev, take: true }).success).toBe(true)
  expect(protocol.BrowserEvent.safeParse({ ...ev, script: 'x' }).success).toBe(false)
  const part = { x: 10, y: 5, w: 60, h: 20, role: 'button', words: 'Compare plans' }
  expect(protocol.BrowserPart.parse(part)).toEqual(part)
  const answer = protocol.BrowserTabsFrame.shape.point
  expect(answer.parse({ request: 1, part, jpeg: 'abcd' })?.jpeg).toBe('abcd')
  expect(answer.safeParse({ request: 1, part, jpeg: 'x' }).success).toBe(false)
  expect(protocol.BrowserPart.safeParse({ ...part, value: 'x' }).success).toBe(false)
})
