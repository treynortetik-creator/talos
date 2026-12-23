import { describe, expect, it } from 'vitest'
import {
  contrastProblems,
  DEFAULT_THEME,
  STOCK_THEME_IDS,
  STOCK_THEMES,
  themeProblems,
  validateTheme,
} from '../src/theme.ts'

const clone = () => structuredClone(DEFAULT_THEME) as unknown as Record<string, Record<string, unknown>>
const withColor = (value: unknown) => {
  const t = clone()
  t.light['--accent'] = value
  return t
}

describe('theme format', () => {
  it('accepts every stock theme', () => {
    expect(STOCK_THEMES.length).toBe(5)
    expect(STOCK_THEME_IDS).toEqual(['talos', 'paper', 'hearth', 'iris', 'harbor'])
    expect(STOCK_THEMES.map((t) => t.name)).toEqual([...STOCK_THEME_IDS])
    for (const t of STOCK_THEMES) {
      expect(Object.keys(t).sort(), t.name).toEqual(['dark', 'light', 'name'])
      const r = validateTheme(t)
      expect(r.ok, `${t.name}: ${r.ok ? '' : r.error}`).toBe(true)
      expect(contrastProblems(t), t.name).toEqual([])
    }
  })

  for (const bad of [
    'url(https://example.com/a.png)',
    'var(--bg)',
    '#fff;}body{display:none',
    'expression(alert(1))',
    '#fff',
    'red',
    '#12345g',
    '#ff0000 ',
    'rgb(0 0 0)',
  ]) {
    it(`refuses the colour ${JSON.stringify(bad)}`, () => {
      const r = validateTheme(withColor(bad))
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).not.toContain('\n')
    })
  }

  // A custom theme saved before themes became colours-only still has radius and fonts: it applies, colours only.
  it('accepts a legacy theme with radius and fonts, ignores their contents and returns it without them', () => {
    for (const legacy of [
      { radius: { '--radius-card': 6 }, fonts: { '--font-ui': 'inter' } },
      { radius: 'anything', fonts: ['Comic Sans', 'url(f.woff)'] },
      { radius: null, fonts: 7 },
    ]) {
      const r = validateTheme({ ...clone(), ...legacy })
      expect(r.ok, JSON.stringify(legacy)).toBe(true)
      if (r.ok) {
        expect(Object.keys(r.theme).sort()).toEqual(['dark', 'light', 'name'])
        expect(r.theme.light).toEqual(DEFAULT_THEME.light)
      }
    }
    expect(validateTheme({ ...clone(), radius: {}, fonts: {}, extra: 1 }).ok).toBe(false)
  })

  it('checks every required pair in both modes', () => {
    for (const [mode, name, bg] of [
      ['dark', '--text-2', '--bg'],
      ['light', '--accent-text', '--bg'],
      ['dark', '--on-accent', '--accent'],
      ['light', '--on-chrome', '--chrome'],
      ['dark', '--text', '--surface'],
    ] as const) {
      const t = clone()
      t[mode][name] = t[mode][bg]
      expect(contrastProblems(t as never).join('\n'), `${mode} ${name}`).toContain(name)
    }
  })
})

describe('themeProblems (K9c): every problem, named', () => {
  it('lists each disallowed key, bad value and missing token, and each low pair', () => {
    const t = structuredClone(STOCK_THEMES[1]) as any
    t.light['--nope'] = '#000000'
    delete t.dark['--accent']
    t.extra = 1
    const p = themeProblems(t)
    expect(p).toEqual(
      expect.arrayContaining([
        'light.--nope: not an allowed token',
        'dark.--accent: missing',
        'extra: not an allowed key',
      ]),
    )
    const low = structuredClone(STOCK_THEMES[1]) as any
    low.light['--text'] = low.light['--bg']
    expect(themeProblems(low).some((l) => l.startsWith('light: --text on --bg'))).toBe(true)
    expect(themeProblems(STOCK_THEMES[1])).toEqual([])
  })
})

describe('a hostile theme cannot flood the refusal', () => {
  const flood = () => {
    const t = structuredClone(STOCK_THEMES[1]) as any
    for (let i = 0; i < 5000; i++) {
      t[`junk${i}`] = 1
      t.light[`--junk${i}`] = '#000000'
    }
    return t
  }

  it('5,000 unknown keys give at most 20 lines and one "...and N more" line that counts the rest', () => {
    const t = flood()
    const p = themeProblems(t)
    expect(p.length).toBe(21)
    const last = p[20] as string
    const m = /^\.\.\.and (\d+) more$/.exec(last)
    expect(m).not.toBeNull()
    expect(Number(m?.[1])).toBe(10_000 - 20)
    expect(p.join('\n').length).toBeLessThan(2000)
    const v = validateTheme(t)
    expect(v.ok).toBe(false)
  })
})
