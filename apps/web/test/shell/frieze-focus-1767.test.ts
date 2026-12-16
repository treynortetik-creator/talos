// #1767: the sidebar's rows showed no focus ring. The frieze is black in both themes, but light mode's --focus is black, so the
// ring was black on black; and the sidebar list scrolls, which clips a ring drawn outside the row. jsdom paints no
// :focus-visible, so this pins the two CSS rules that fix it. It does not measure contrast: cream (#f3e6cf) on the chrome
// (#0c0a09 or #141110) is far above 3:1 by the token values, but nothing here renders it.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (f: string) => readFileSync(resolve(process.cwd(), 'apps/web/src/theme', f), 'utf8')

describe('focus ring on the black frieze', () => {
  it('the frieze takes the cream focus colour in every theme', () => {
    const rule = /:root\[data-brand="talos"\] \.frieze\s*\{([^}]*)\}/.exec(read('tokens.css'))
    expect(rule?.[1]).toMatch(/--focus:\s*var\(--talos-cream\)/)
  })

  it('a ring inside the frieze sits inside the control, so the scrolling list cannot clip it', () => {
    const rule = /\.frieze \*:focus-visible\s*\{([^}]*)\}/.exec(read('app.css'))
    expect(rule?.[1]).toMatch(/outline-offset:\s*-2px/)
  })
})
