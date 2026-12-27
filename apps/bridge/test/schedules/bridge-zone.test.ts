// The app and the tick must name one slot for one moment. launchd runs the tick with no TZ, so Chronos reads the Mac's own zone;
// a TZ in bridge.env, or in the shell the bridge started from, must not make the bridge's Chronos calls read another one (#2086).
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeProgram, t } from '@talos-app/testkit'
import { loadEnv } from '../../src/config.ts'
import type { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'
import { discover } from '../../src/schedules/discovery.ts'
import { testTempDir } from '../temp-dirs.ts'
import { ChronosBox, draft, REPO, TZ } from './chronos-box.ts'

setDefaultTimeout(t(60_000))
const NOW = '2026-10-05T12:05:00Z'
/** 14 hours ahead of UTC and 10 behind: whatever zone this machine is in, at least one differs from it. */
const ZONES = ['Pacific/Kiritimati', 'Pacific/Honolulu']

let box: ChronosBox | undefined
let adapter: ChronosAdapter | undefined
afterEach(() => {
  adapter?.close()
  box?.dispose()
  adapter = undefined
  box = undefined
})

/** The Chronos the app ships, whose wrapper sets no TZ of its own: it reads what its caller passes, like the installed one. */
function shippedBox(): ChronosBox {
  const b = new ChronosBox(NOW, TZ, join(REPO, 'apps', 'chronos'))
  const s = readFileSync(`${b.bin}-body`, 'utf8')
  const next = s.replace(` TZ='${TZ}'`, '')
  expect(next).not.toBe(s)
  fakeProgram(b.bin, next)
  b.configure({ sessionRunner: 'talos' })
  return b
}

/**
 * The bridge's own Chronos adapter, from a bridge.env and the environment the bridge was started in (`shellTz`), the way a start
 * builds it. The test process's own TZ is not changed (a bun test file cannot put its time zone back); that a TZ in the real
 * process never reaches the Chronos child is chronos-adapter-identity.test.ts, in a process of its own.
 */
async function bridgeAdapter(b: ChronosBox, file: string, shellTz?: string): Promise<ChronosAdapter> {
  const home = testTempDir('talos-bridge-zone-')
  writeFileSync(join(home, 'bridge.env'), `${file}\n`, { mode: 0o600 })
  const env = loadEnv({
    TALOS_APP_HOME: home,
    HOME: b.home,
    PATH: process.env.PATH,
    TALOS_APP_CHRONOS_BIN: b.bin,
    ...(shellTz ? { TZ: shellTz } : {}),
  })
  const d = await discover(env, {
    meta: { threadOf: () => null, offerAgeS: () => null },
    now: () => Date.parse(NOW),
    clockIso: () => NOW,
    chronosNow: () => b.now,
    timeoutMs: t(20_000),
  })
  expect(d.state).toBe('ready')
  adapter = d.chronos as ChronosAdapter
  return adapter
}

/** `chronos api <verb>` with no TZ in its environment: what a process started by launchd gets. */
const tickApi = <T>(b: ChronosBox, verb: string[]) => b.api<T>(verb)
type Due = { due: Array<{ id: string; ds: string }> }

for (const [zone, where] of [
  [ZONES[0], 'bridge.env'],
  [ZONES[1], 'the process environment'],
] as const)
  test(`TZ=${zone} in ${where}: the bridge and the tick agree on the zone, the due slots and the claim`, async () => {
    box = shippedBox()
    const times = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`)
    const hourly = draft({ id: 'hourly', when: { type: 'times', times, days: 'daily' } as never, catchup_min: 60 })
    box.create(hourly, '2026-10-03T12:05:00Z') // made before the slot in every zone
    const a = await bridgeAdapter(
      box,
      where === 'bridge.env' ? `TZ=${zone}` : '',
      where === 'bridge.env' ? undefined : zone,
    )

    const tick = tickApi<{ tz: string }>(box, ['snapshot'])
    const tickDue = tickApi<Due>(box, ['due', '--for', 'session']).due.map((d) => [d.id, d.ds])
    expect(tickDue).toHaveLength(1)

    const due = await a.dueForSession()
    expect(due.map((d) => [d.id, d.ds])).toEqual(tickDue as never)
    expect((await a.snapshot()).health.tz).toBe(tick.tz)
    const claimed = await a.claim('hourly', {
      runId: 'r_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      ds: tickDue[0]?.[1] ?? null,
      fireAt: null,
      manual: false,
      again: false,
      bridgeInstance: 'bridge-1',
    })
    expect(claimed).toMatchObject({ ok: true, ds: tickDue[0]?.[1] })
    // the slot the app holds is the one the tick sees as taken
    expect(tickApi<Due>(box, ['due', '--for', 'session']).due).toEqual([])
  })
