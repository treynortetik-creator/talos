// A cold run in which no source answers has skipped nothing yet, so the cold period must outlive it. The store's `cold_since` marks
// it: set on a cold run that no source answered, cleared by the first run that one does. Cold itself is still "the heartbeat was off
// longer than its limit" (`last_run`, R1-8) or `cold_since` set. Seeding writes the ages straight into the store, so no test moves
// the clock by days (that fires thousands of timers). A row is posted after the run returns, so every "is not in the text" check
// first waits for a row of the same run that must be there.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock, t } from '@talos-app/testkit'
import { emptyStore, storeFile } from '../../src/heartbeat/store.ts'
import { HARNESS_START_MS, type Harness, startHarness, waitFor } from '../helpers.ts'
import { cmd, config, item, type Kit, kit, MON_1000_UTC, ok, printing, script, tmpDir } from './kit.ts'

const HOUR = 3600_000
const COLD_AFTER = 3 * 24 * HOUR
let h: Harness
let clock: ReturnType<typeof fakeClock>
let k: Kit
afterEach(async () => {
  await h?.stop()
})
async function start() {
  clock = fakeClock(MON_1000_UTC)
  h = await startHarness({ clock, config: (c) => ({ ...c, timezone: 'UTC', quiet_window: null }) })
  k = kit(h, clock)
}
const iso = (agoH: number) => new Date(clock.now() - agoH * HOUR).toISOString()
type Seed = { ran: number | null; sources: Record<string, number | null>; coldSince?: number }
/** A store as a heartbeat leaves it: each source answered N hours ago (null: never), the heartbeat ran `ran` hours ago (null: no record). */
function seed(s: Seed) {
  const st = emptyStore()
  for (const [id, agoH] of Object.entries(s.sources))
    st.sources[id] = { cursor: { n: 1 }, last_ok: agoH === null ? null : iso(agoH), fail_streak: 0 }
  st.last_run = s.ran === null ? null : iso(s.ran)
  if (s.coldSince !== undefined) st.cold_since = iso(s.coldSince)
  writeFileSync(storeFile(h.home, false, 'beat'), JSON.stringify(st))
}
const killed = (d: string, id = 'ss') => cmd(id, script(d, `k-${id}`, 'kill -9 $$'))
const answering = (d: string, items: unknown[], id = 'ss') => cmd(id, printing(d, `p-${id}`, ok(items, { n: 2 })))
const asked = (d: string, id = 'ss') => JSON.parse(readFileSync(join(d, `p-${id}.stdin`), 'utf8'))
const texts = () => k.rows().map((r) => r.text)
const rowWith = (s: string) => waitFor(() => texts().some((t) => t.includes(s)), 5000, `a row with "${s}"`)
const rowFor = async (s: string) => {
  await rowWith(s)
  return texts().find((t) => t.includes(s)) as string
}
const run = (sources: unknown[]) => k.run(config(sources), { coldAfterMs: COLD_AFTER })
const hop = () => clock.set(clock.now() + HOUR)
const offRows = () => texts().filter((t) => t.includes('was off for') || t.includes('started over')).length

describe('a cold run that nobody answers', () => {
  test(
    'says it was off for 4 days AND that the check failed, in one message, and promises only what will happen',
    async () => {
      await start()
      seed({ ran: 96, sources: { ss: 96 } })
      const r = await run([killed(tmpDir())])
      expect(r.result.outcome).toBe('failed')
      const text = await rowFor('Heartbeat was off for 4 days.')
      expect(k.rows().length).toBe(1)
      expect(text).toContain('Heartbeat check failed: ss (')
      expect(text).toContain('The backlog will be skipped once a source answers.')
      expect(text).not.toContain('Skipped the backlog') // nothing was looked at, so nothing was skipped yet
      expect(text.indexOf('Heartbeat check failed')).toBeLessThan(text.indexOf('Heartbeat was off'))
    },
    HARNESS_START_MS + t(20_000),
  )
})

describe('the first answer ends it', () => {
  test(
    'the next run, with the source back and holding a backlog, skips it once, counts from the start of the off period, and clears cold_since',
    async () => {
      await start()
      seed({ ran: 96, sources: { ss: 96 } })
      await run([killed(tmpDir())])
      hop()
      const d = tmpDir()
      const r = await run([answering(d, [item('old1'), item('old2')])])
      expect(r.result.outcome).toBe('fyi')
      expect(asked(d)).toMatchObject({ cursor: null, since: null }) // every source starts over
      expect(k.store().items['ss|old1'].state).toBe('surfaced')
      expect(k.store().cold_since ?? null).toBeNull()
      await rowWith('Heartbeat was off for 4 days. Skipped the backlog (2 items).') // 97 hours since the heartbeat last ran
      expect(texts().some((t) => t.includes('Item old1'))).toBe(false) // same row: the digest is one message
      // and the run after is a normal one
      hop()
      await run([answering(d, [item('old1'), item('old2'), item('fresh')])])
      expect(asked(d)).toMatchObject({ cursor: { n: 2 }, since: iso(1) })
      await rowWith('Item fresh')
      expect(offRows()).toBe(2) // the failed run's line and the skipping run's; none after
    },
    HARNESS_START_MS + t(20_000),
  )
})
