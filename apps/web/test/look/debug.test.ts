// @vitest-environment jsdom
import { PROBLEM_LIMITS } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  applyUrlFlag,
  formatLine,
  LOOK_DEBUG_KEY,
  lookDebugOn,
  recentLookLines,
  recordLookLine,
  resetLookLines,
  withLookTrace,
} from '../../src/features/look/debug.ts'

const LINE = /^look path=(3d|crossfade|none) why=[a-z-]+ warm=(-|\d+) prep=(-|\d+) first=(-|\d+) median=(-|\d+)$/

beforeEach(() => {
  localStorage.clear()
  resetLookLines()
})
afterEach(() => {
  localStorage.clear()
  resetLookLines()
})

describe('the look debug line', () => {
  it('is off by default: nothing is recorded and no badge is drawn', () => {
    recordLookLine({ path: '3d', why: 'ok' })
    expect(recentLookLines()).toEqual([])
    expect(document.querySelector('[data-testid="look-debug-badge"]')).toBeNull()
    expect(withLookTrace('steps')).toBe('steps')
  })

  it('?lookdebug=1 turns it on and keeps it on this device; ?lookdebug=0 turns it off', () => {
    applyUrlFlag('?x=1&lookdebug=1')
    expect(localStorage.getItem(LOOK_DEBUG_KEY)).toBe('1')
    expect(lookDebugOn()).toBe(true)
    applyUrlFlag('?other=1') // no parameter: left as it is
    expect(lookDebugOn()).toBe(true)
    applyUrlFlag('?lookdebug=0')
    expect(lookDebugOn()).toBe(false)
  })

  it('the stored key works on its own', () => {
    localStorage.setItem(LOOK_DEBUG_KEY, '1')
    recordLookLine({ path: 'crossfade', why: 'reduce-motion' })
    expect(recentLookLines()).toHaveLength(1)
  })

  it('writes one line of words and whole numbers, shows it in a tap-through hidden badge, and keeps the last ones', () => {
    localStorage.setItem(LOOK_DEBUG_KEY, '1')
    recordLookLine({ path: '3d', why: 'ok', warmMs: 412.4, prepMs: 35.6, firstMs: 21, medianMs: 16.7 })
    expect(recentLookLines()[0]).toBe('look path=3d why=ok warm=412 prep=36 first=21 median=17')
    const badge = document.querySelector<HTMLElement>('[data-testid="look-debug-badge"]')
    expect(badge?.textContent).toBe(recentLookLines()[0])
    expect(badge?.getAttribute('aria-hidden')).toBe('true')
    expect(badge?.style.pointerEvents).toBe('none')
    for (let i = 0; i < 30; i++) recordLookLine({ path: 'none', why: 'not-a-tap' })
    expect(recentLookLines()).toHaveLength(20)
    expect(document.querySelectorAll('[data-testid="look-debug-badge"]')).toHaveLength(1)
    for (const l of recentLookLines()) expect(l).toMatch(LINE)
  })

  it('missing numbers read as a dash, and no free text can get in', () => {
    expect(formatLine({ path: 'none', why: 'plain' })).toBe('look path=none why=plain warm=- prep=- first=- median=-')
    expect(formatLine({ path: '3d', why: 'ok', medianMs: Number.NaN, prepMs: -1 })).toMatch(LINE)
  })

  it("the last lines go after the owner's note, inside its cap, and the note is never cut", () => {
    localStorage.setItem(LOOK_DEBUG_KEY, '1')
    for (let i = 0; i < 5; i++) recordLookLine({ path: '3d', why: 'ok', medianMs: i })
    const out = withLookTrace('my note')
    expect(out.startsWith('my note')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(PROBLEM_LIMITS.stepsChars)
    expect(out.split('\n').filter((l) => l.startsWith('look ')).length).toBe(3)
    expect(out).toContain('median=4')
    // a note that leaves room for fewer lines gets fewer; one that leaves none gets none, and is returned whole
    const one = withLookTrace('x'.repeat(PROBLEM_LIMITS.stepsChars - 120))
    expect(one.startsWith('x'.repeat(PROBLEM_LIMITS.stepsChars - 120))).toBe(true)
    expect(one.length).toBeLessThanOrEqual(PROBLEM_LIMITS.stepsChars)
    const full = 'y'.repeat(PROBLEM_LIMITS.stepsChars)
    expect(withLookTrace(full)).toBe(full)
  })
})
