// Library pins (#1819): the owner's pinned documents live in config.json (`library_pins`), so every device sees the same list.
// The list is read leniently (a bad entry costs that entry only) and the helpers keep it capped and newest first.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  checkConfigPatch,
  LIBRARY_PINS_MAX,
  LibraryPin,
  pinsWith,
  pinsWithout,
  pinTitleOf,
} from '../src/index.ts'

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
  it('is an empty list when the file does not say', () => {
    expect(parse({}).library_pins).toEqual([])
  })
  it('keeps a well formed pin as it is', () => {
    expect(parse({ library_pins: [pin('1')] }).library_pins).toEqual([pin('1')])
  })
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
  it('drops a pin whose path or id does not fit its kind', () => {
    const c = parse({
      library_pins: [
        { ...pin('1'), path: 'https://elsewhere.example/a' },
        { ...pin('2'), id: 'x/../y', path: '/media/x/../y' },
        pagePin({ path: `/media/${PAGE}` }),
        pagePin({ id: mid('3'), path: `/p/${mid('3')}` }),
        pin('4'),
        pagePin(),
      ],
    })
    expect(c.library_pins.map((p) => p.id)).toEqual([mid('4'), PAGE])
  })
  it('keeps the first of a repeated id', () => {
    const c = parse({ library_pins: [pin('1', '2026-12-16T10:00:00.000Z'), { ...pin('1'), title: 'again' }] })
    expect(c.library_pins).toHaveLength(1)
    expect(c.library_pins[0]?.title).toBe('Doc 1')
  })
  for (const junk of [7, null, 'pins', {}])
    it(`reads ${JSON.stringify(junk)} as no pins`, () => {
      expect(parse({ library_pins: junk }).library_pins).toEqual([])
    })
  it('ignores entries past the cap', () => {
    const many = Array.from({ length: LIBRARY_PINS_MAX + 5 }, (_, i) => pin(`${i}`))
    expect(parse({ library_pins: many }).library_pins).toHaveLength(LIBRARY_PINS_MAX)
  })
})

describe('pinsWith / pinsWithout', () => {
  it('a new pin goes first; pinning again keeps one entry and its first pinned_at', () => {
    const a = pin('a', '2026-12-16T09:00:00.000Z')
    const b = pin('b', '2026-12-16T10:00:00.000Z')
    const two = pinsWith(pinsWith([], a) ?? [], b) ?? []
    expect(two.map((p) => p.id)).toEqual([mid('b'), mid('a')])
    const again = pinsWith(two, { ...a, pinned_at: '2026-12-17T00:00:00.000Z' }) ?? []
    expect(again.map((p) => p.id)).toEqual([mid('b'), mid('a')])
    expect(again[1]?.pinned_at).toBe('2026-12-16T09:00:00.000Z')
  })
  it('at the cap a new pin is refused (null) and nothing is evicted; a pin already there is still fine', () => {
    const full = Array.from({ length: LIBRARY_PINS_MAX }, (_, i) => pin(`${i}`))
    expect(pinsWith(full, pin('new'))).toBeNull()
    expect(pinsWith(full, pin('0'))).toEqual(full)
  })
  it('unpinning removes that id only', () => {
    expect(pinsWithout([pin('a'), pin('b')], mid('a')).map((p) => p.id)).toEqual([mid('b')])
  })
  it('a title is one line and capped', () => {
    expect(pinTitleOf('  a\nb  ')).toBe('a b')
    expect(pinTitleOf('x'.repeat(500)).length).toBeLessThanOrEqual(200)
    expect(pinTitleOf('   ')).toBe('Untitled')
  })
})

describe('the write path is strict (config.patch)', () => {
  const ok = (p: unknown) => checkConfigPatch({ library_pins: p }).ok
  it('takes a valid list, an empty one and null', () => {
    expect(ok([pin('a'), pin('b')])).toBe(true)
    expect(ok([])).toBe(true)
    expect(ok(null)).toBe(true)
  })
  it('refuses a list with one bad entry instead of dropping it and saying ok', () => {
    expect(checkConfigPatch({ library_pins: [pin('a'), { id: 5 }] })).toEqual({ ok: false, path: 'library_pins' })
    expect(ok([{ ...pin('a'), kind: 'video' }])).toBe(false)
  })
  it('refuses a repeated id, a list past the cap, and a non-list', () => {
    expect(ok([pin('a'), pin('a')])).toBe(false)
    expect(ok(Array.from({ length: LIBRARY_PINS_MAX + 1 }, (_, i) => pin(`${i}`)))).toBe(false)
    expect(ok('pins')).toBe(false)
    expect(ok({})).toBe(false)
  })
  it('refuses a path that is not the app path of its id, and an id that is not a media or page id', () => {
    expect(ok([{ ...pin('a'), path: 'https://elsewhere.example/a' }])).toBe(false)
    expect(ok([{ ...pin('a'), id: 'x/../y', path: '/media/x/../y' }])).toBe(false)
    expect(ok([pagePin({ path: `/media/${PAGE}` })])).toBe(false)
    expect(ok([pagePin({ id: mid('a'), path: `/p/${mid('a')}` })])).toBe(false)
  })
  it('takes a valid file pin and a valid page pin', () => {
    expect(ok([pin('a')])).toBe(true)
    expect(ok([pagePin()])).toBe(true)
  })
  it('refuses an unknown key on write (read strips it, write does not take it)', () => {
    expect(ok([{ ...pin('a'), thread_id: 'general' }])).toBe(false)
    expect(LibraryPin.safeParse({ ...pin('a'), thread_id: 'general' }).success).toBe(true)
  })
  it('a file pin may carry its mime type and size, which the Library needs to open it', () => {
    expect(ok([{ ...pin('a'), mime: 'application/pdf', size: 1200 }])).toBe(true)
    expect(ok([{ ...pin('a'), size: -1 }])).toBe(false)
  })
})
