import { describe, expect, it } from 'vitest'
import { capacitorPlatform, isNativeShell } from '../src/lib/native'

describe('capacitorPlatform', () => {
  it('is ios inside the shell', () => {
    const scope = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios' } }
    expect(capacitorPlatform(scope)).toBe('ios')
    expect(isNativeShell(scope)).toBe(true)
  })
})

describe('isNativeShell is the iPhone shell only', () => {
  it('is false for a Capacitor Android web view and for a child frame', () => {
    expect(isNativeShell({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' } })).toBe(false)
    const ios = { isNativePlatform: () => true, getPlatform: () => 'ios' }
    expect(isNativeShell({ Capacitor: ios })).toBe(true)
    expect(isNativeShell({ Capacitor: ios, top: {} })).toBe(false)
    const win: Record<string, unknown> = { Capacitor: ios }
    win.top = win
    expect(isNativeShell(win)).toBe(true)
  })
})
