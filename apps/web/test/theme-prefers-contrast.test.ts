// gate-reads: apps/web/src/theme/tokens.css
// Increase contrast (macOS Accessibility) reaches WebKit as `prefers-contrast: more`: the theme answers it with stronger
// secondary text and borders, in light, in dark (system) and for an explicit Dark choice (#1808).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(import.meta.dirname, '../src/theme/tokens.css'), 'utf8')
const i = css.indexOf('@media (prefers-contrast: more)')
const more = i < 0 ? '' : css.slice(i)

describe('prefers-contrast: more in tokens.css', () => {
  it('has a block at all', () => expect(i).toBeGreaterThan(-1))
  it('strengthens secondary text and borders in light', () => {
    expect(more).toMatch(
      /:root\[data-brand="talos"\],\s*:root\[data-brand="talos"\]\[data-theme="light"\]\s*\{[^}]*--text-2:/,
    )
    expect(more).toMatch(/\[data-theme="light"\]\s*\{[^}]*--line:/)
  })
  it('strengthens them for the system dark mode and for an explicit Dark choice', () => {
    expect(more).toMatch(
      /prefers-color-scheme: dark[^{]*\{\s*:root\[data-brand="talos"\]:not\(\[data-theme="light"\]\)\s*\{[^}]*--text-2:[^}]*--line:/,
    )
    expect(more).toMatch(/\[data-theme="dark"\]\s*\{[^}]*--text-2:[^}]*--line:/)
  })
})
