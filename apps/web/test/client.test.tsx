import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { getPlatform, webPlatform } from '../src/lib/platform.ts'

// The suite renders without Vitest globals, so Testing Library's automatic cleanup never registers.
afterEach(cleanup)

describe('platform adapter', () => {
  it('openExternal refuses non-http(s) URLs', () => {
    expect(webPlatform.openExternal('javascript:alert(1)')).toBe(false)
    expect(webPlatform.openExternal('data:text/html,hi')).toBe(false)
    expect(getPlatform()).toBe(webPlatform)
  })
})
