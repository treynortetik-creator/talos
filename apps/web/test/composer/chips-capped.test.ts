// #923: ten ready chips plus a multi-line caption pushed Send below a phone viewport. The chip list is bounded with or
// without the keyboard up, so it scrolls instead of growing the card.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'apps/web/src/theme/app.css'), 'utf8')

describe('composer chip list height', () => {
  it('is capped even when the keyboard is down', () => {
    const rule = /(^|\n)\.composer-chips\s*\{([^}]*)\}/.exec(css)
    expect(rule?.[2]).toMatch(/max-height:\s*min\(/)
    expect(rule?.[2]).toMatch(/overflow-y:\s*auto/)
  })
})
