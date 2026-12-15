// #1436: Main held because the Mac app is not there (a login launch that macOS ended after Gatekeeper's prompt leaves only the helper).
// The helper never opens the app: it tells the owner once per boot, and not for a deliberate quit or an app that runs.
import { expect, it } from 'bun:test'
import { APP_AWAY_LINE, appAwayNotice, ownerQuitHolds } from '../../src/supervisor/app-away-notice.ts'

function rig(o: { running?: boolean | undefined; quit?: boolean } = {}) {
  let now = 0
  const state = { running: 'running' in o ? o.running : false, quit: o.quit ?? false }
  const said: string[] = []
  const audit: string[] = []
  const n = appAwayNotice({
    say: (t) => said.push(t),
    appRunning: async () => state.running,
    ownerQuit: () => state.quit,
    now: () => now,
    audit: (e) => audit.push(e),
  })
  const at = async (s: number, held = true) => {
    now = s
    n(held)
    await new Promise<void>((r) => setImmediate(r))
  }
  return { at, said, audit, state }
}

it('login launch killed: after the grace period the owner is told once, in plain words', async () => {
  const r = rig()
  await r.at(0)
  await r.at(30)
  expect(r.said).toEqual([])
  await r.at(61)
  expect(r.said).toEqual([APP_AWAY_LINE])
  expect(APP_AWAY_LINE).toBe("Talos isn't open. Open Talos to start your agent.")
  await r.at(500)
  expect(r.said).toHaveLength(1)
  expect(r.audit).toEqual(['main_app_away_told'])
})

it('quit, then a Main restart: a deliberate quit says nothing, however long the hold', async () => {
  const r = rig({ quit: true })
  for (const s of [0, 61, 400, 4000]) await r.at(s)
  expect(r.said).toEqual([])
})

it('an app that runs, or whose state cannot be told, says nothing', async () => {
  const r = rig({ running: true })
  await r.at(0)
  await r.at(100)
  r.state.running = undefined
  await r.at(200)
  expect(r.said).toEqual([])
})

it('alternating hold reasons never tell twice: the cap is per helper boot, not per hold', async () => {
  const r = rig()
  let t = 0
  for (let i = 0; i < 6; i++) {
    await r.at(t)
    t += 70
    await r.at(t)
    t += 1
    await r.at(t, false) // another hold reason, then back
    t += 1
  }
  expect(r.said).toEqual([APP_AWAY_LINE])
})

it('a quit that stands only counts when it is of this boot; a marker nobody can read counts as a quit', () => {
  const boot = 1_000_000
  expect(ownerQuitHolds(null, boot)).toBe(false)
  expect(ownerQuitHolds(JSON.stringify({ at: boot + 5 }), boot)).toBe(true)
  expect(ownerQuitHolds(JSON.stringify({ at: boot - 5 }), boot)).toBe(false) // before this boot: the session ended, a login launch is expected
  expect(ownerQuitHolds('not json', boot)).toBe(true)
  expect(ownerQuitHolds('{"at":"soon"}', boot)).toBe(true)
})
