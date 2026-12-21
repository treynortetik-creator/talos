// Canary for #2105: Claude Code draws context parts under its input box ("N% until auto-compact", "auto-compact next",
// "Context low (N% context used)"). The key guard refused one it did not know for three hours. BoxFrame / box-frame.ts read these
// parts by pattern, and this test reads the CLI installed on THIS machine and says so loudly when the words in its bundle move, so a
// new Claude Code version is checked against the patterns the day it lands instead of when a thread goes deaf. No CLI installed (CI):
// skipped.
import { describe, expect, test } from 'bun:test'
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// The strings the patterns in box-frame.ts (STATUS_PARTS) and BoxFrame.swift (statusParts) were written from, in the 2.1.353 bundle.
// "% until auto-compact" is named there in a comment (the bundle's template pieces are stored apart), the others as template pieces.
// The core every Claude Code on the fleet (2.1.283, 2.1.322, 2.1.353) shares, and the forms of the low-context warning of which at least
// one must be there (they differ by version: "% context used" and "auto-compact next" in 2.1.353, "% remaining)" in 2.1.322 and 2.1.353).
// Not checked, because only one version has them: "Run /compact to compact & continue" (2.1.322).
const CORE = ['% until auto-compact', 'Context low (']
const LOW_FORMS = ['auto-compact next', '% context used', '% remaining)']
const HINT_STRINGS = [...CORE, ...LOW_FORMS]

// The versions whose bundles were read for these strings (2.1.351, 2.1.352 and 2.1.353 each hold the core and a low-context form).
// Only these fail the test: another version on a machine (older or newer) gets a loud warning and a skip, so the canary never blocks a
// gate on a CLI nobody has read yet (R1-5 of #2105).
export const KNOWN_FROM = '2.1.351'
export const KNOWN_TO = '2.1.353'
const parts3 = (v: string): number[] => v.split('.').map(Number)
export function inKnownRange(version: string | undefined): boolean {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false
  const [a, b, c] = parts3(version) as [number, number, number]
  const cmp = (x: string) => {
    const [p, q, r] = parts3(x) as [number, number, number]
    return a - p || b - q || c - r
  }
  return cmp(KNOWN_FROM) >= 0 && cmp(KNOWN_TO) <= 0
}

/** The CLI this machine runs: `claude` on the PATH, else the newest version the installer keeps. undefined when none. */
export function installedClaude(): string | undefined {
  const onPath = Bun.which('claude')
  if (onPath) {
    try {
      const real = realpathSync(onPath)
      if (statSync(real).size > 1_000_000) return real // a real executable, not a script wrapper
    } catch {}
  }
  const dir = join(homedir(), '.local', 'share', 'claude', 'versions')
  if (!existsSync(dir)) return undefined
  const versions = readdirSync(dir)
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const newest = versions.at(-1)
  return newest ? join(dir, newest) : undefined
}

/** Which of `needles` the file holds, read in chunks (the bundle is hundreds of MB). */
export function stringsFound(file: string, needles: string[]): Set<string> {
  const found = new Set<string>()
  const pats = needles.map((n) => ({ n, b: Buffer.from(n, 'utf8') }))
  const keep = Math.max(...pats.map((p) => p.b.length)) - 1
  const chunk = Buffer.alloc(8 * 1024 * 1024 + keep)
  const fd = openSync(file, 'r')
  try {
    let carry = 0
    for (;;) {
      const got = readSync(fd, chunk, carry, chunk.length - carry, null)
      if (got === 0) break
      const view = chunk.subarray(0, carry + got)
      for (const p of pats) if (!found.has(p.n) && view.includes(p.b)) found.add(p.n)
      if (found.size === pats.length) break
      carry = Math.min(keep, view.length)
      view.copy(chunk, 0, view.length - carry)
    }
  } finally {
    closeSync(fd)
  }
  return found
}

const claude = installedClaude()

describe('the installed Claude Code still has the context hint words the status-row patterns were written from', () => {
  test('the scanner finds a string that is there and none that is not (control)', () => {
    const f = import.meta.path
    // built in pieces: this file holds the text it would otherwise search for
    const here = `HINT_${'STRINGS'}`
    expect([...stringsFound(f, [here, `zz-no-such-${'string'}-zz`])]).toEqual([here])
  })
  test('the known range: 2.1.351 to 2.1.353 and nothing else (control)', () => {
    for (const v of ['2.1.351', '2.1.352', '2.1.353']) expect(inKnownRange(v), v).toBe(true)
    for (const v of ['2.1.350', '2.1.354', '2.2.0', '2.0.999', '3.0.0', 'unknown version', undefined])
      expect(inKnownRange(v), String(v)).toBe(false)
  })
  // skip: no Claude Code is installed on this machine (CI), so there is no bundle to read
  test.skipIf(!claude)('every hint string is still in the bundle (fails only for a version in the known range)', () => {
    const found = stringsFound(claude as string, HINT_STRINGS)
    const missing = [...CORE.filter((x) => !found.has(x)), ...(LOW_FORMS.some((x) => found.has(x)) ? [] : LOW_FORMS)]
    const version = /\/(\d+\.\d+\.\d+)(?:@|\/|$)/.exec(claude as string)?.[1] ?? 'unknown version'
    const message =
      `Claude Code ${version} (${claude}) does not contain ${JSON.stringify(missing)}${missing.length > 3 ? ' (none of the low-context forms)' : ''}. ` +
      'The status-row patterns for its context parts (apps/bridge/src/supervisor/box-frame.ts STATUS_PARTS and ' +
      'apps/desktop/Sources/TalosDesktopCore/BoxFrame.swift statusParts) were written from these words (#2105). Find what this version ' +
      'draws under the input box, update both patterns and the vectors in apps/desktop/Tests/Fixtures/key-guard-vectors.json, then ' +
      'update the lists here. A row Talos does not know refuses every key to the thread.'
    if (!inKnownRange(version)) {
      // skip: a version nobody has read the bundle of; a loud warning, never a failed gate
      if (missing.length > 0)
        console.warn(
          `WARNING: the Claude Code canary SKIPPED its check: version ${version} is outside ${KNOWN_FROM} to ${KNOWN_TO} and its bundle lacks ${JSON.stringify(missing)}. ${message}`,
        )
      return
    }
    expect(missing, message).toEqual([])
  })
})
