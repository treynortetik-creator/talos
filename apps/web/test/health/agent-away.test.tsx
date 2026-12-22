// #2414: the agent is disconnected but its computer is on and can restart it. Home and Health offer the same Restart as the thread
// banner, and none of the three says to wake the computer. And with a network that blocks the live connection (#2320), no notice
// about the Mac stands beside the sentence about the network.
import type { HealthStatusT } from '@talos-app/protocol'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HealthBanner } from '../../src/features/health/HealthBanner.tsx'
import { HealthScreen } from '../../src/features/health/HealthScreen.tsx'
import { Banners } from '../../src/features/threads/Banners.tsx'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { resetLinkShownForTests, setLinkGraceForTests } from '../../src/lib/linkShown.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from './status.ts'

afterEach(() => {
  cleanup()
  setLinkGraceForTests(0)
  resetLinkShownForTests()
  vi.unstubAllGlobals()
})

const HOUR_AGO = new Date(Date.now() - 3600_000).toISOString()
const RESTART = '/settings/agent-threads?section=agent'
type Presence = { restart_helper?: boolean; superseded?: boolean }
type Blocked = false | 'maybe' | 'yes'

/** The agent gone for an hour, as the relay's status and its presence frame both say it. */
function show(
  ui: React.ReactElement,
  o: { presence?: Presence; bridge?: Partial<HealthStatusT['bridge']>; blocked?: Blocked } = {},
) {
  const status = statusOf({
    at: new Date().toISOString(),
    mac_problems: ['bridge_offline'],
    mod: { state: 'unknown', last_seen: null, expected: true } as never,
    bridge: { online: false, last_seen: HOUR_AGO, down_since: HOUR_AGO, ...o.bridge },
  })
  const fetched = vi.fn(async () => new Response(JSON.stringify(status), { status: 200 }))
  vi.stubGlobal('fetch', fetched)
  const c = setup()
  c.store.setState((s) => ({
    connection: o.blocked ? 'unreachable' : 'online',
    presence: { ...s.presence, bridge_online: false, last_seen: HOUR_AGO, ...o.presence },
  }))
  const meta = createMetaStore()
  if (o.blocked) meta.setState({ liveBlocked: o.blocked })
  renderWith(<MetaProvider store={meta}>{ui}</MetaProvider>, c)
  return Object.assign(fetched, { client: c })
}
const said = () => document.body.textContent ?? ''
const restart = () => screen.queryByRole('link', { name: 'Restart' })
/** The status is in and drawn. */
const settled = async (fetched: ReturnType<typeof show>) => {
  await waitFor(() => expect(fetched).toHaveBeenCalled())
  await new Promise((r) => setTimeout(r, 30))
}

describe('the agent is disconnected and its computer can restart it', () => {
  for (const [name, ui] of [
    ['Home', <HealthBanner key="h" />],
    ['a thread', <Banners key="b" />],
    ['Health', <HealthScreen key="s" />],
  ] as const)
    it(`${name} offers the restart and never says to wake the computer`, async () => {
      await settled(show(ui, { presence: { restart_helper: true } }))
      expect(said()).toContain('Your agent is disconnected.')
      expect(restart()?.getAttribute('href')).toBe(RESTART)
      expect(said()).not.toMatch(/is offline|asleep|[Ww]ake/)
    })

  for (const [name, ui] of [
    ['Home', <HealthBanner key="h" />],
    ['a thread', <Banners key="b" />],
    ['Health', <HealthScreen key="s" />],
  ] as const)
    it(`${name}, in an app that was opened just now (the wait for short drops still runs), offers it too`, async () => {
      resetLinkShownForTests()
      setLinkGraceForTests(null)
      await settled(show(ui, { presence: { restart_helper: true } }))
      expect(restart()?.getAttribute('href')).toBe(RESTART)
      expect(said()).not.toMatch(/is offline|offline since|asleep|[Ww]ake/)
    })

  for (const [name, ui] of [
    ['Home', <HealthBanner key="h" />],
    ['a thread', <Banners key="b" />],
  ] as const)
    it(`${name} is quiet as soon as the agent is back, though the last status is older`, async () => {
      const x = show(ui, { presence: { restart_helper: true } })
      await settled(x)
      expect(restart()).not.toBeNull()
      act(() =>
        x.client.store.setState((s) => ({
          presence: { ...s.presence, bridge_online: true, restart_helper: false },
        })),
      )
      expect(restart()).toBeNull()
      expect(said()).not.toMatch(/is offline|asleep|disconnected|[Ww]ake/)
      // a short drop right after that does not bring the old status back
      resetLinkShownForTests()
      setLinkGraceForTests(null)
      act(() => x.client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: false } })))
      expect(said()).not.toMatch(/is offline|asleep|disconnected|[Ww]ake/)
    })

  it('Health’s rows say what is disconnected, and the mod row does not call the Mac offline', async () => {
    await settled(show(<HealthScreen />, { presence: { restart_helper: true } }))
    expect((await screen.findByTestId('health-row-bridge')).textContent).toMatch(/agent disconnected since/)
    expect(screen.getByTestId('health-row-mod').textContent).toContain('Unknown while the agent is disconnected')
  })
})

describe('no restart where it could not work', () => {
  it('the computer itself is off: Home says to wake it, Health says it is offline', async () => {
    show(<HealthBanner />)
    const banner = await screen.findByTestId('health-banner')
    expect(banner.getAttribute('data-kind')).toBe('bridge_offline')
    expect(banner.textContent).toMatch(/offline/)
    expect(within(banner).getByRole('link', { name: 'Health' })).toBeTruthy()
    expect(restart()).toBeNull()
    cleanup()
    await settled(show(<HealthScreen />))
    expect((await screen.findByTestId('health-row-bridge')).textContent).toMatch(/offline since/)
    expect(restart()).toBeNull()
  })

  it('the server refused the computer’s key: that message, and no restart, on Home and Health', async () => {
    const o = { presence: { restart_helper: true }, bridge: { auth_refused_at: HOUR_AGO } }
    show(<HealthBanner />, o)
    await waitFor(() => expect(screen.getByTestId('health-banner').getAttribute('data-kind')).toBe('key_refused'))
    expect(restart()).toBeNull()
    cleanup()
    show(<HealthScreen />, o)
    await screen.findByTestId('health-row-bridge')
    await waitFor(() => expect(restart()).toBeNull())
  })
})

describe('a network that blocks the live connection', () => {
  for (const restart_helper of [true, false])
    for (const [name, ui, id] of [
      ['Home', <HealthBanner key="h" />, 'health-banner'],
      ['a thread', <Banners key="b" />, undefined],
    ] as const)
      it(`${name} says only that, not what the Mac does (helper: ${restart_helper})`, async () => {
        const fetched = show(ui, { blocked: 'yes', presence: restart_helper ? { restart_helper } : {} })
        await settled(fetched)
        await waitFor(() => expect(said()).toContain("This network blocks Talos's live connection."))
        if (id) expect(screen.getByTestId(id).getAttribute('data-kind')).toBe('network_blocked')
        else expect(screen.queryByTestId('health-banner')).toBeNull()
        expect(said()).not.toMatch(/is offline|asleep|agent is disconnected|[Ww]ake/)
        expect(restart()).toBeNull()
      })

  it('a refused key still stands beside it: another network does not repair that', async () => {
    show(<Banners />, { blocked: 'yes', bridge: { auth_refused_at: HOUR_AGO } })
    await screen.findByText("This network blocks Talos's live connection.")
    expect(await screen.findByRole('button', { name: 'More (2)' })).toBeTruthy()
  })
})
