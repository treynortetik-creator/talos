// A shortcut the Mac app or macOS takes first can never fire, so the recorder refuses it and says who owns it.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  captureChord,
  captureRefusal,
  MAC_TAKEN_CHORDS,
  macTakenBy,
  supportedChord,
} from '../../src/lib/captureChord.ts'

const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { metaKey: true, ...init })

describe('Mac-taken shortcuts', () => {
  it('names the Mac app command that owns the chord', () => {
    expect(macTakenBy('KeyH', false, true)).toBe('Used by the Mac app: Hide Talos')
    expect(macTakenBy('KeyQ', false, true)).toBe('Used by the Mac app: Quit Talos')
    expect(macTakenBy('Digit4', true, true)).toBe('Used by macOS: screenshot')
    expect(macTakenBy('KeyH', false, false)).toBeNull()
  })
  it('refuses to record them and explains why', () => {
    const ev = key({ key: 'h', code: 'KeyH' })
    expect(captureChord(ev, true, 'web')).toBeNull()
    expect(captureRefusal(ev, true)).toBe('Used by the Mac app: Hide Talos')
    expect(captureChord(key({ key: 'j', code: 'KeyJ' }), true, 'web')).toEqual({ code: 'KeyJ' })
  })
  it('drops a saved override that is now taken, on a Mac only', () => {
    expect(supportedChord({ code: 'KeyM' }, 'web', true)).toBe(false)
    expect(supportedChord({ code: 'KeyM' }, 'web', false)).toBe(true)
  })
  it('matches the Mac menu in AppMenuSpec.swift', () => {
    const swift = readFileSync(join(process.cwd(), 'apps/desktop/Sources/TalosDesktopCore/AppMenuSpec.swift'), 'utf8')
    for (const k of ['h', 'm', 'q', ',', '?']) expect(swift).toContain(`key: "${k}"`)
    expect(
      MAC_TAKEN_CHORDS.filter((t) => !t.label.startsWith('macOS'))
        .map((t) => t.label)
        .sort(),
    ).toEqual(['Hide Talos', 'Minimize', 'Quit Talos', 'Settings', 'Talos Help'])
  })
})
