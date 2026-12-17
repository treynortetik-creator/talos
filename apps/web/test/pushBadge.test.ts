import { describe, expect, it } from 'vitest'
import { pushBadgeToApply } from '../src/features/pwa/pushLogic.ts'

describe('the icon number a push may set', () => {
  it('leaves the icon to the page while the push thread is on screen', () => {
    expect(pushBadgeToApply(3, true)).toBeUndefined()
    expect(pushBadgeToApply(0, true)).toBeUndefined()
  })
  it('applies the relay number otherwise', () => {
    expect(pushBadgeToApply(3, false)).toBe(3)
    expect(pushBadgeToApply(0, false)).toBe(0)
    expect(pushBadgeToApply(undefined, false)).toBeUndefined()
  })
})
