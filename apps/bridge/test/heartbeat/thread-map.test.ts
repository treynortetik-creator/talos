// HB4 R2-5: a card never waits long on Chronos, and a heartbeat thread's limits do not fail open when Chronos cannot be read.
// Real bridge, real Chronos CLI; "unreadable" and "slow" are the Chronos wrapper script swapped for one that fails or sleeps.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HEARTBEAT_META_KEY } from '@talos-app/protocol'
import { fakeProgram } from '@talos-app/testkit'
import { draft, longTimeouts, type SchedHarness, startSched, tempHome } from '../schedules/harness.ts'
import { cmd, config, ok, printing, tmpDir } from './kit.ts'

longTimeouts()

const T0930 = '2026-10-05T13:30:00Z' // before the 09:45 slot: no run, so no store file unless a test makes one
const HB = 'inbox'
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const cfgOf = ((c: { threads: unknown[] }) => ({
  ...c,
  threads: [
    ...c.threads,
    {
      id: 'trip',
      name: 'Trip',
      kind: 'fixed',
      order: 5,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
    },
  ],
})) as never

async function begin() {
  const cfg = config([cmd('news', printing(tmpDir('hb-tm-'), 'n', ok([])))])
  const home = tempHome()
  writeFileSync(join(home, 'schedules-meta.json'), JSON.stringify({ jobs: { beat: { thread_id: HB } } }))
  h = await startSched({
    real: true,
    now: T0930,
    home,
    jobs: [
      draft({
        id: 'beat',
        name: 'Heartbeat',
        when: { type: 'times', days: 'weekdays', times: ['09:45', '12:15', '14:45', '17:15'] },
        catchup_min: 60,
        meta: { [HEARTBEAT_META_KEY]: cfg } as never,
      }),
    ],
    heartbeat: { secondMs: 200 },
    config: cfgOf,
  })
  // a good snapshot has been read by now (the bridge lists schedules at start)
  await h.app.expectFrame('schedule.status', () => true, { direction: 'in', timeoutMs: 15_000 }).catch(() => undefined)
}
const tool = async (name: string, args: Record<string, unknown>) =>
  (await h.bridge.callTool(name, args)) as { isError?: boolean; content: Array<{ text: string }> }
const card = (over: Record<string, unknown> = {}) =>
  tool('card', {
    thread_id: HB,
    kind: 'generic',
    title: 'Reply to Dana',
    primary_label: 'Send reply',
    kill_label: 'Kill reply',
    risk: 'low',
    origin: 'background',
    ...over,
  })
const pending = (thread = HB) => h.bridge.ctx.ledger.list('pending').filter((r) => r.thread_id === thread)
const chronosBin = () => h.box.bin
const breakChronos = (body: string) => {
  fakeProgram(chronosBin(), `#!/bin/sh\n${body}\n`)
}
const mapFile = () => join(h.home, 'heartbeat-threads.json')

describe('the heartbeat thread map', () => {
  test('after a restart with Chronos unreadable, the heartbeat thread is still limited (saved map)', async () => {
    await begin()
    for (const t of ['one', 'two', 'three']) expect((await card({ title: t })).content[0]?.text).toContain('pending')
    expect(existsSync(mapFile())).toBe(true)
    await h.stop()
    breakChronos('echo "chronos is gone" >&2; exit 1')
    const next = await startSched({ box: h.box, home: h.home, now: T0930, config: cfgOf })
    h = next
    const r = await card({ title: 'after restart', origin: 'chat' })
    expect(r.content[0]?.text).toContain('plain line')
    expect(pending().length).toBe(3)
  })

  test('with Chronos unreadable AND no saved map, a thread that has a heartbeat store is still limited', async () => {
    await begin()
    for (const t of ['one', 'two', 'three']) await card({ title: t })
    writeFileSync(join(h.home, 'heartbeat-state.beat.json'), '{}') // the job has run before
    await h.stop()
    rmSync(mapFile(), { force: true })
    breakChronos('exit 1')
    h = await startSched({ box: h.box, home: h.home, now: T0930, config: cfgOf })
    const r = await card({ title: 'unknown map', origin: 'chat' })
    expect(r.content[0]?.text).toContain('plain line')
  })
})
