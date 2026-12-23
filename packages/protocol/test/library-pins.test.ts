// Library pins (#1819): the owner's pinned documents live in config.json (`library_pins`), so every device sees the same list.
// The list is read leniently (a bad entry costs that entry only) and the helpers keep it capped and newest first.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import { AgentConfig, checkConfigPatch, LIBRARY_PINS_MAX, pinsWith } from '../src/index.ts'

const parse = (extra: Record<string, unknown>) => AgentConfig.parse({ ...defaultConfig, ...extra })
// a media id is `md_` + 26 characters of a ULID; these are made from a short name so a test can read them
const mid = (n: string) => `md_${n.replace(/\W/g, '').toUpperCase().padStart(26, '0').slice(-26)}`
const pin = (name: string, at = '2026-12-16T10:00:00.000Z') => ({
  id: mid(name),
  kind: 'file' as const,
  title: `Doc ${name}`,
  path: `/media/${mid(name)}`,
  pinned_at: at,
})
const PAGE = 'pg_01JBF3V7Q8K2M4N6P8R0S2T4AB'
const pagePin = (over: Record<string, unknown> = {}) => ({
  id: PAGE,
  kind: 'page' as const,
  title: 'Rota',
  path: `/p/${PAGE}`,
  pinned_at: '2026-12-16T10:00:00.000Z',
  ...over,
})

describe('config library_pins', () => {
  it('drops a bad entry and keeps the rest and the whole config', () => {
    const c = parse({
      library_pins: [pin('1'), { id: 5 }, null, 'x', { ...pin('2'), kind: 'video' }, pin('3')],
    })
    expect(c.library_pins.map((p) => p.id)).toEqual([mid('1'), mid('3')])
    expect(c.agent.name).toBe('Talos')
  })
  it('strips an unknown key from a stored pin instead of dropping the pin (an older or newer build wrote it)', () => {
    const c = parse({ library_pins: [{ ...pin('1'), thread_id: 'general' }] })
    expect(c.library_pins).toEqual([pin('1')])
  })
})

describe('pinsWith / pinsWithout', () => {
  it('at the cap a new pin is refused (null) and nothing is evicted; a pin already there is still fine', () => {
    const full = Array.from({ length: LIBRARY_PINS_MAX }, (_, i) => pin(`${i}`))
    expect(pinsWith(full, pin('new'))).toBeNull()
    expect(pinsWith(full, pin('0'))).toEqual(full)
  })
})

describe('the write path is strict (config.patch)', () => {
  const ok = (p: unknown) => checkConfigPatch({ library_pins: p }).ok
  it('refuses a list with one bad entry instead of dropping it and saying ok', () => {
    expect(checkConfigPatch({ library_pins: [pin('a'), { id: 5 }] })).toEqual({ ok: false, path: 'library_pins' })
    expect(ok([{ ...pin('a'), kind: 'video' }])).toBe(false)
  })
  it('refuses a path that is not the app path of its id, and an id that is not a media or page id', () => {
    expect(ok([{ ...pin('a'), path: 'https://elsewhere.example/a' }])).toBe(false)
    expect(ok([{ ...pin('a'), id: 'x/../y', path: '/media/x/../y' }])).toBe(false)
    expect(ok([pagePin({ path: `/media/${PAGE}` })])).toBe(false)
    expect(ok([pagePin({ id: mid('a'), path: `/p/${mid('a')}` })])).toBe(false)
  })
})
