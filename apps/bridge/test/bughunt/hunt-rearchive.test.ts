import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import { eventually } from '../helpers.ts'
import { draft, longTimeouts, type SchedHarness, startSched } from '../schedules/harness.ts'

longTimeouts()
setDefaultTimeout(t(60_000))
const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => {})
})
const PROJ = {
  id: 'projb',
  name: 'Proj B',
  icon: '📁',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}
const setArchived = (h: SchedHarness, id: string, archived: boolean) =>
  h.bridge.ctx.config.update((c) => ({ ...c, threads: c.threads.map((t) => (t.id === id ? { ...t, archived } : t)) }))

test('archiving a thread again after a restore pauses its background job again and says so', async () => {
  const h: SchedHarness = await startSched({
    jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })],
    config: (c) => ({ ...c, threads: [...c.threads, PROJ as (typeof c.threads)[number]] }),
  })
  stops.push(() => h.stop())
  const svc = h.bridge.ctx.schedules
  const def = h.bridge.ctx.config.config.default_thread
  expect(svc?.sidecar.setThread('bg-job', PROJ.id)).toBe(true)
  const paused = async () => (await svc?.refresh(true))?.schedules.find((s) => s.id === 'bg-job')?.paused
  const notices = () =>
    h.relay.rec
      .of('reply', 'from_bridge')
      .filter(
        (f) =>
          f.message.thread_id === def &&
          f.message.author === 'system' &&
          (f.message.text ?? '').includes('is archived'),
      )
  setArchived(h, PROJ.id, true)
  await svc?.refresh(true)
  await eventually(async () => expect(await paused()).toBe(true))
  await eventually(() => expect(notices().length).toBe(1))
  setArchived(h, PROJ.id, false)
  await svc?.refresh(true)
  h.box.api(['pause'], { scope: { id: 'bg-job' }, paused: false })
  await h.advance(60_000)
  expect(await paused()).toBe(false)
  // timing-ok: the 8-day prune window is the behaviour under test (fake clock)
  h.clock.set(h.clock.now() + 3 * 24 * 3600_000)
  setArchived(h, PROJ.id, true)
  await svc?.refresh(true)
  await h.advance(60_000)
  expect(await paused()).toBe(true)
  expect(notices().length).toBe(2)
})
