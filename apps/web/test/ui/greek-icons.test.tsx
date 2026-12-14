// @vitest-environment jsdom
// The black-figure icons: every listed name has both tiles at all three sizes on disk, the nav draws them with a 1x/2x srcset in the
// chosen tile, the tile setting flips them all at once and is kept on this device, a thread wears its figure (or keeps today's
// look when it has none), and the thread editor's picker saves a pick and clears it again.
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { GREEK_THREAD_ICONS, GREEK_TILES, type ThreadT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { AppearanceSection } from '../../src/features/settings/sections.tsx'
import { BottomBar, NAV_ICON_PX, Sidebar } from '../../src/features/threads/Nav.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import {
  GREEK_ART_NAMES,
  GREEK_NAV_ICONS,
  getIconTile,
  setIconTile,
  TILE_KEY,
  threadGreekArt,
} from '../../src/ui/greekIcons.ts'
import { ThreadIcon } from '../../src/ui/ThreadIcon.tsx'
import { resolveThreadIcon } from '../../src/ui/threadIcons.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

const DIR = join(__dirname, '../../public/icons/greek')
const SMALL = 8 * 1024 + 512 // 28 and 56 px: aim is under ~8 KB each; the busiest figures sit just over
const BIG = 24 * 1024 // 96 px

beforeEach(() => {
  localStorage.clear()
  setIconTile('terracotta')
})
afterEach(cleanup)

describe('the files', () => {
  it('has every listed name in both tiles at all three sizes, each small', () => {
    for (const name of GREEK_ART_NAMES)
      for (const tile of GREEK_TILES)
        for (const px of [28, 56, 96]) {
          const f = join(DIR, `${name}-${tile}-${px}.png`)
          expect(existsSync(f), f).toBe(true)
          expect(statSync(f).size, f).toBeLessThan(px === 96 ? BIG : SMALL)
        }
  })
  it('lists the nav icons and every gallery figure that has art', () => {
    for (const n of GREEK_NAV_ICONS) expect(GREEK_ART_NAMES, n).toContain(n)
    for (const n of GREEK_THREAD_ICONS) expect(threadGreekArt(n), n).toBeDefined()
  })
  it('draws helios as itself', () => {
    expect(GREEK_ART_NAMES).toContain('helios')
    expect(resolveThreadIcon('alpha', 'helios')).toEqual({ kind: 'greek', name: 'helios' })
  })
  it('leaves a glyph key, an emoji and an unknown name to the old rules', () => {
    expect(threadGreekArt('briefcase')).toBeUndefined()
    expect(resolveThreadIcon('alpha', 'briefcase').kind).toBe('glyph')
    expect(resolveThreadIcon('alpha', '🦉').kind).toBe('art')
    expect(resolveThreadIcon('alpha', 'hecate').kind).toBe('art')
  })
})

const thread = (id: string, order: number, icon?: string) =>
  ({
    id,
    name: id[0]?.toUpperCase() + id.slice(1),
    kind: 'fixed',
    order,
    notify: 'all',
    archived: false,
    created_at: '2026-10-01T00:00:00.000Z',
    ...(icon ? { icon } : {}),
  }) as ThreadT

const nav = () => screen.getByLabelText('Sidebar')
const art = (root: HTMLElement) => [...root.querySelectorAll('img[data-greek]')] as HTMLImageElement[]

describe('the nav', () => {
  it('draws the Greek icons with 28, 56 and 96 px candidates in the chosen tile, empty alt, size set', async () => {
    const client = setup()
    renderWith(<Sidebar />, client)
    fireEvent.keyDown(screen.getByRole('button', { name: /^Settings/ }), { key: 'ArrowUp' }) // opens the bottom group's menu
    const imgs = art(nav())
    const names = imgs.map((i) => i.dataset.greek)
    expect(names).toEqual(expect.arrayContaining(['needs', 'nyx', 'settings']))
    // Search and New thread are a plain magnifying glass and plus on the tile: the art read as a bowl and a scroll
    expect(names).not.toContain('search')
    expect(names).not.toContain('newthread')
    expect(document.querySelector('[data-glyph="search"] svg')).toBeTruthy()
    expect(document.querySelector('[data-glyph="plus"] svg')).toBeTruthy()
    // Schedules wears an hourglass on the same tile
    expect(
      screen.getByRole('menuitem', { name: /^Schedules/ }).querySelector('[data-glyph="hourglass"] svg'),
    ).toBeTruthy()
    // the Needs you and bottom icons are drawn 15 % over the old 20 px
    for (const n of ['needs', 'nyx', 'settings'])
      expect(nav().querySelector(`img[data-greek="${n}"]`)?.getAttribute('width')).toBe(String(NAV_ICON_PX))
    expect(NAV_ICON_PX).toBe(23)
    for (const i of imgs) {
      expect(i.getAttribute('alt')).toBe('')
      expect(i.getAttribute('width')).toBeTruthy()
      expect(i.getAttribute('height')).toBeTruthy()
      expect(i.getAttribute('loading')).toBe('eager')
      const f = (px: number) => `/icons/greek/${i.dataset.greek}-terracotta-${px}.png`
      // the fallback is the smallest file that is not smaller than the draw
      const w = Number(i.getAttribute('width'))
      expect(i.getAttribute('src')).toBe(f(w <= 28 ? 28 : w <= 56 ? 56 : 96))
      expect(i.getAttribute('srcset')).toBe(`${f(28)} 28w, ${f(56)} 56w, ${f(96)} 96w`)
      expect(i.getAttribute('sizes')).toBe(`${i.getAttribute('width')}px`)
    }
  })

  it('flips every icon to the cream tile when the setting changes, and back', async () => {
    renderWith(<Sidebar />, setup())
    fireEvent.keyDown(screen.getByRole('button', { name: /^Settings/ }), { key: 'ArrowUp' }) // opens the bottom group's menu
    expect(art(document.body).every((i) => i.dataset.tile === 'terracotta')).toBe(true)
    act(() => setIconTile('cream'))
    const now = art(document.body)
    expect(now.length).toBeGreaterThan(4)
    for (const i of now) expect(i.getAttribute('srcset')).toContain('-cream-28.png 28w, ')
    const glyphs = [...document.querySelectorAll<HTMLElement>('[data-glyph]')]
    expect(glyphs.length).toBe(3) // search, new thread, and Schedules' hourglass
    expect(glyphs.every((g) => g.dataset.tile === 'cream')).toBe(true)
    act(() => setIconTile('terracotta'))
    expect(art(document.body).every((i) => i.dataset.tile === 'terracotta')).toBe(true)
  })

  it('shows a thread with an icon as its figure, and one without as it was', () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      threads: [...s.threads.filter((x) => x.id === 'inbox'), thread('alpha', 1, 'athena'), thread('beta', 2)],
    }))
    renderWith(<Sidebar />, client)
    const row = (name: string) => within(nav()).getByRole('link', { name: new RegExp(`^${name}`) })
    expect(row('Alpha').querySelector('img[data-greek="athena"]')).toBeTruthy()
    expect(row('Beta').querySelector('img[data-greek]')).toBeNull()
    // the old look: Beta's black-figure art picked by its id
    expect(row('Beta').querySelector('img[src^="/brand/thread-icons/"]')).toBeTruthy()
  })
})

describe('the Icon tiles setting', () => {
  it('defaults to Terracotta, flips on a click, and is kept on this device only', async () => {
    const client = setup()
    renderWith(<AppearanceSection readOnly={false} />, client)
    const group = screen.getByRole('radiogroup', { name: 'Icon tiles' })
    expect(within(group).getByRole('radio', { name: 'Terracotta' }).getAttribute('aria-checked')).toBe('true')
    const before = JSON.stringify(client.store.getState().config)
    await userEvent.click(within(group).getByRole('radio', { name: 'Cream' }))
    expect(within(group).getByRole('radio', { name: 'Cream' }).getAttribute('aria-checked')).toBe('true')
    expect(getIconTile()).toBe('cream')
    expect(localStorage.getItem(TILE_KEY)).toBe('cream')
    expect(JSON.stringify(client.store.getState().config)).toBe(before) // nothing goes to the Mac
    await userEvent.click(within(group).getByRole('radio', { name: 'Terracotta' }))
    expect(localStorage.getItem(TILE_KEY)).toBeNull()
  })
  it('falls back to Terracotta on a value it does not know', () => {
    localStorage.setItem(TILE_KEY, 'bronze')
    expect(getIconTile()).toBe('terracotta')
  })
})

describe('the thread editor picker', () => {
  const open = (icon?: string) => {
    const client = setup()
    const t = { ...(client.store.getState().threads.find((x) => x.id === 'general') as ThreadT) }
    delete t.icon
    if (icon) t.icon = icon
    renderWith(<ThreadOverviewPage thread={t} tab="settings" />, client)
    return client
  }
  const saved = (c: ReturnType<typeof setup>) => c.store.getState().threads.find((x) => x.id === 'general')?.icon

  it('offers every figure as a tile, in the chosen tile colour, with the current one marked', async () => {
    open('hermes')
    for (const n of GREEK_THREAD_ICONS) expect(screen.getByTestId(`greek-pick-${n}`)).toBeTruthy()
    expect(screen.getByTestId('greek-pick-hermes').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('greek-pick-zeus').getAttribute('aria-pressed')).toBe('false')
    act(() => setIconTile('cream'))
    expect(screen.getByTestId('greek-pick-zeus').querySelector('img')?.getAttribute('src')).toContain('-cream-')
  })

  it('saves the pick through the thread write, and Automatic clears it', async () => {
    const client = open()
    expect(saved(client)).toBe('💬') // the store holds the seeded emoji; the editor opens with none
    await userEvent.click(screen.getByTestId('greek-pick-athena'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved(client)).toBe('athena'))
    cleanup()
    renderWith(
      <ThreadOverviewPage
        thread={client.store.getState().threads.find((x) => x.id === 'general') as ThreadT}
        tab="settings"
      />,
      client,
    )
    expect(screen.getByTestId('greek-pick-athena').getAttribute('aria-pressed')).toBe('true')
    await userEvent.click(screen.getByRole('button', { name: 'Automatic icon' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved(client)).toBeUndefined())
  })
})

describe('sharp at the real sizes', () => {
  it('offers the 96 px file for a 44 px draw, with sizes set to that width', () => {
    renderWith(<ThreadIcon id="alpha" icon="athena" size={44} />, setup())
    const img = document.querySelector('img[data-greek="athena"]') as HTMLImageElement
    expect(img.getAttribute('sizes')).toBe('44px')
    expect(img.getAttribute('srcset')).toContain('athena-terracotta-96.png 96w')
    expect(img.getAttribute('src')).toContain('-56.png') // the smallest file that is not smaller than the draw
  })
})

describe('the thread colour with a figure', () => {
  it('stays as a thin ring around the tile, and a thread with no colour has none', () => {
    renderWith(<ThreadIcon id="alpha" icon="athena" color="orange" size={40} />, setup())
    const ring = document.querySelector('[data-greek-ring]') as HTMLElement
    expect(ring.getAttribute('data-thread-color')).toBe('orange')
    expect(ring.style.boxShadow).toContain('2px')
    expect(ring.style.width).toBe('40px')
    expect(ring.querySelector('img[data-greek="athena"]')).toBeTruthy()
    cleanup()
    renderWith(<ThreadIcon id="alpha" icon="athena" size={40} />, setup())
    expect(document.querySelector('[data-greek-ring]')).toBeNull()
    expect(document.querySelector('img[data-greek="athena"]')).toBeTruthy()
  })
  it('an unknown colour key draws no ring', () => {
    renderWith(<ThreadIcon id="alpha" icon="athena" color="bronze" size={40} />, setup())
    expect(document.querySelector('[data-greek-ring]')).toBeNull()
  })
})

describe('the sidebar mark', () => {
  const mark = () => screen.getByLabelText(/^Talos is /)
  it("is the owner's mascot at rest, working and worried, never the black-figure tile", () => {
    renderWith(<Sidebar />, setup())
    expect(mark().getAttribute('aria-label')).toBe('Talos is ready')
    expect(mark().classList.contains('mascot-pleased')).toBe(true)
    expect(document.querySelector('img[data-greek="mascot"]')).toBeNull()
    cleanup()

    const working = setup()
    working.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'working', since: new Date().toISOString() } },
    }))
    renderWith(<Sidebar />, working)
    expect(mark().getAttribute('aria-label')).toBe('Talos is working')
    expect(mark().classList.contains('mascot-working')).toBe(true)
    cleanup()

    const offline = setup({ macOffline: true })
    const seen = (at: number) =>
      offline.store.setState((s) => ({
        presence: { ...s.presence, last_seen: new Date(at).toISOString() },
      }))
    seen(Date.now())
    renderWith(<Sidebar />, offline)
    expect(mark().getAttribute('aria-label')).toBe('Talos is worried')
    expect(mark().classList.contains('mascot-worried')).toBe(true)
    act(() => seen(Date.now() - 6 * 60_000))
    expect(mark().getAttribute('aria-label')).toBe('Talos is sleeping')
  })
})

describe('the phone menu and the bottom bar', () => {
  const realMatchMedia = window.matchMedia
  afterEach(() => {
    window.matchMedia = realMatchMedia
    usePhonePanel.setState({ open: null, path: '', thread: null })
  })

  it('the menu draws the Greek icons, in the chosen tile', async () => {
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width: 767px'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
    usePhonePanel.setState({ open: 'menu', path: '/t/general', thread: 'general' })
    renderWith(<PhoneChrome />, setup(), '/t/general', '/t/:thread')
    const menu = await screen.findByTestId('phone-menu')
    const names = art(menu).map((i) => i.dataset.greek)
    expect(names).toEqual(expect.arrayContaining(['needs', 'nyx', 'settings', 'bug']))
    expect(menu.querySelector('[data-glyph="search"]')).toBeTruthy()
    expect(menu.querySelector('[data-glyph="plus"]')).toBeTruthy()
    for (const i of art(menu)) expect(i.getAttribute('src')).toBe(`/icons/greek/${i.dataset.greek}-terracotta-28.png`)
    act(() => setIconTile('cream'))
    expect(art(menu).every((i) => i.dataset.tile === 'cream')).toBe(true)
  })

  it('the bottom bar uses the same set for Needs you, Settings and Report a bug', () => {
    renderWith(<BottomBar />, setup())
    const bar = screen.getByRole('navigation', { name: 'Main' })
    const names = art(bar).map((i) => i.dataset.greek)
    expect(names).toEqual(expect.arrayContaining(['needs', 'settings', 'bug']))
    expect(
      within(bar)
        .getByRole('link', { name: /Needs you/ })
        .querySelector('img[data-greek="needs"]'),
    ).toBeTruthy()
    expect(
      within(bar)
        .getByRole('link', { name: /Settings/ })
        .querySelector('img[data-greek="settings"]'),
    ).toBeTruthy()
  })
})

describe('the picker search', () => {
  it('filters the figures by name, and says so when nothing matches', async () => {
    const client = setup()
    const t = client.store.getState().threads.find((x) => x.id === 'general') as ThreadT
    renderWith(<ThreadOverviewPage thread={t} tab="settings" />, client)
    const box = screen.getByLabelText('Search icons')
    await userEvent.type(box, 'ath')
    expect(screen.getByTestId('greek-pick-athena')).toBeTruthy()
    expect(screen.queryByTestId('greek-pick-zeus')).toBeNull()
    await userEvent.clear(box)
    await userEvent.type(box, 'zzzz')
    expect(screen.queryByTestId('greek-pick-athena')).toBeNull()
    expect(screen.getByText(/No icon matches/)).toBeTruthy()
  })
})

describe('the Icon tiles swatches', () => {
  it('rings the selected swatch so the tile shows against the accent fill', async () => {
    renderWith(<AppearanceSection readOnly={false} />, setup())
    const sw = (name: string) => screen.getByRole('radio', { name }).querySelector('img') as HTMLImageElement
    expect(sw('Terracotta').className).toContain('--on-accent')
    expect(sw('Cream').className).not.toContain('--on-accent')
    await userEvent.click(screen.getByRole('radio', { name: 'Cream' }))
    expect(sw('Cream').className).toContain('--on-accent')
    expect(sw('Terracotta').className).not.toContain('--on-accent')
  })
})
