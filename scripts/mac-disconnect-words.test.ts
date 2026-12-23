// gate-reads: apps/desktop/Sources/TalosDesktop/WebWindow.swift apps/desktop/Sources/TalosDesktopCore/MacWords.swift
// gate-reads: apps/desktop/Sources/TalosDesktopCore/AppMover.swift
// The Mac app's "Sign out of the Talos window" and "Disconnect this Mac" sit next to each other, so each alert has to say what it does
// that the other does not, in words the owner knows. This reads the Swift source, so it runs where there is no Swift; the Swift copy
// tests (MacWordsGuardTests, AppMoverTests, MainThreadAndNoticesGuiTests) hold the built strings.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const src = (rel: string) => readFileSync(join(ROOT, 'apps/desktop/Sources', rel), 'utf8')
const WORDS = src('TalosDesktopCore/MacWords.swift')

/** The value of `public static let <name> = "..."` (on the same line or the next). */
function constant(text: string, name: string): string {
  const m = new RegExp(`static let ${name} =\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text)
  if (!m) throw new Error(`no fixed string called ${name}`)
  return (m[1] ?? '').replace(/\\u\{([0-9A-Fa-f]+)\}/g, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
}

describe('Sign out of the Talos window and Disconnect this Mac', () => {
  it('each alert says what it does that the other does not', () => {
    const signOut = constant(WORDS, 'signOutBody')
    const disconnect = constant(WORDS, 'disconnectBody')
    expect(signOut).toContain('This Mac stays one of your approved devices')
    expect(disconnect).toContain('This Mac stops being one of your approved devices')
    // and each names the other one
    expect(signOut).toContain('Disconnect this Mac')
    expect(disconnect).toContain('Signing out of the Talos window')
    for (const s of [signOut, disconnect]) expect(s).toContain('new setup code')
  })
})
