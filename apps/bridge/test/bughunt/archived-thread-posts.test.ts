// Bug hunt 2026-11-10 #5: a post into an archived thread "succeeded" and vanished (the app leaves archived threads out of
// the list and the badges). The agent's posting tools now refuse it and name the default thread; a background job whose
// result thread is archived posts to the default thread, and the live bridge pauses that job once, with a notice.
import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { AdapterError } from '../../src/schedules/chronos-adapter.ts'
import { eventually, type Harness, startHarness } from '../helpers.ts'
import { draft, longTimeouts, type SchedHarness, sleep, startSched } from '../schedules/harness.ts'

longTimeouts()

const stops: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => {})
})

const archive = (h: Harness, id: string, archived = true) =>
  h.bridge.ctx.config.update((c) => ({
    ...c,
    threads: c.threads.map((t) => (t.id === id ? { ...t, archived } : t)),
  }))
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
type Cfg = NonNullable<NonNullable<Parameters<typeof startHarness>[0]>['config']>
const withProj =
  (archived = false): Cfg =>
  (c) => ({ ...c, threads: [...c.threads, { ...PROJ, archived } as (typeof c.threads)[number]] })
const repliesIn = (h: Harness, thread: string) =>
  h.relay.rec.of('reply', 'from_bridge').filter((f) => f.message.thread_id === thread)
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''

describe('bug hunt #5: the agent posts into an archived thread', () => {
  test('reply and attach are refused with the thread and the default thread named; nothing is stored or sent; reading still works', async () => {
    const h = await startHarness({ config: withProj() })
    stops.push(() => h.stop())
    const def = h.bridge.ctx.config.config.default_thread
    const id = PROJ.id
    expect((await h.bridge.callTool('reply', { thread_id: id, text: 'before the archive' })).isError).toBeFalsy()
    archive(h, id)
    const before = repliesIn(h, id).length

    const r = await h.bridge.callTool('reply', { thread_id: id, text: 'late-reply' })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain(`Thread "${id}" is archived`)
    expect(text(r)).toContain('Nothing was posted')
    expect(text(r)).toContain(`Post it to "${def}" instead`)
    // the alias takes the same path
    expect((await h.bridge.callTool('reply', { chat_id: id, text: 'late-reply' })).isError).toBe(true)

    const file = join(h.home, 'note.txt')
    writeFileSync(file, 'hello')
    const a = await h.bridge.callTool('attach', { thread_id: id, path: file })
    expect(a.isError).toBe(true)
    expect(text(a)).toContain('is archived')

    await sleep(150)
    expect(repliesIn(h, id).length).toBe(before)
    const stored = h.bridge.ctx.store.page({ thread_id: id, limit: 50 }).messages.map((m) => m.text)
    expect(stored).toEqual(['before the archive'])

    // the history of an archived thread can still be read
    const read = await h.bridge.callTool('read_thread', { thread_id: id })
    expect(read.isError).toBeFalsy()
    expect(text(read)).toContain('before the archive')

    // the agent does what the error says: the default thread takes it
    const ok = await h.bridge.callTool('reply', { thread_id: def, text: `late-reply (about ${id})` })
    expect(ok.isError).toBeFalsy()
    // and once the owner unarchives the thread, posting there works again
    archive(h, id, false)
    expect((await h.bridge.callTool('reply', { thread_id: id, text: 'back' })).isError).toBeFalsy()
  })

  test('an archived default thread (a hand edit) is never named as the place to post instead', async () => {
    const h = await startHarness()
    stops.push(() => h.stop())
    const def = h.bridge.ctx.config.config.default_thread
    archive(h, def)
    const r = await h.bridge.callTool('reply', { thread_id: def, text: 'x' })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('Ask the owner to unarchive it')
    expect(text(r)).not.toContain('instead')
  })

  test('a card cannot create a pending approval in an archived thread', async () => {
    const h = await startHarness({ config: withProj(true) })
    stops.push(() => h.stop())
    const result = await h.bridge.callTool('card', {
      thread_id: PROJ.id,
      kind: 'generic',
      title: 'Review draft',
      primary_label: 'Approve',
      kill_label: 'Dismiss',
      risk: 'low',
      origin: 'chat',
    })
    const pending = h.bridge.ctx.ledger.list('pending').filter((row) => row.thread_id === PROJ.id)
    expect({ pending: pending.length, refused: result.isError === true }).toEqual({ pending: 0, refused: true })
  })
})

describe('bug hunt: a thread archived while an attachment uploads', () => {
  test('a thread archived during an attachment upload receives no file message', async () => {
    const h = await startHarness({ config: withProj() })
    stops.push(() => h.stop())
    const { tempHome } = await import('../helpers.ts')
    const path = join(tempHome('thread-upload-'), 'report.txt')
    writeFileSync(path, 'Report')
    const media = h.bridge.ctx.media
    const upload = media.upload.bind(media)
    media.upload = async (...args) => {
      const ref = await upload(...args)
      archive(h, PROJ.id)
      return ref
    }
    const result = await h.bridge.callTool('attach', { thread_id: PROJ.id, path })
    expect(h.bridge.ctx.config.thread(PROJ.id)?.archived).toBe(true)
    expect({ refused: result.isError === true, sent: repliesIn(h, PROJ.id).length }).toEqual({ refused: true, sent: 0 })
  })
})

describe('bug hunt #5: a background job whose result thread is archived', () => {
  const sidecarWith = (home: string, thread: string) =>
    writeFileSync(
      join(home, 'schedules-meta.json'),
      JSON.stringify({
        adapter: 'chronos',
        jobs: { 'bg-job': { thread_id: thread } },
        offers: {},
        inflight: {},
        runs: {},
        notified: {},
      }),
    )

  test('the headless run posts to the default thread, not the archived one, and list_threads does not mark the archived one', async () => {
    const live = await startSched({ jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })] })
    const def = live.bridge.ctx.config.config.default_thread
    const id = PROJ.id
    const home = live.home
    await live.stop()
    stops.push(async () => live.box.dispose())
    sidecarWith(home, id)
    const hl = await startHarness({
      home,
      config: withProj(true),
      startBridge: false,
      env: { CHRONOS_JOB: 'bg-job', PATH: process.env.PATH ?? '/usr/bin:/bin' },
      bridge: { headless: true },
    })
    stops.push(() => hl.stop())
    expect(hl.bridge.ctx.config.thread(id)?.archived).toBe(true)
    expect(hl.bridge.ctx.schedules?.headlessJobThread()).toBeNull()
    const list = JSON.parse(text(await hl.bridge.callTool('list_threads', {}))) as {
      default_thread: string
      threads: Array<{ id: string; name: string }>
    }
    expect(list.default_thread).toBe(def)
    expect(list.threads.some((t) => t.name.includes("this job's thread"))).toBe(false)
    // the run's own reply to the archived thread is refused like anyone else's
    expect((await hl.bridge.callTool('reply', { thread_id: id, text: 'result' })).isError).toBe(true)
  })

  test('the live bridge pauses the job once and says why in the default thread; a job the owner resumes anyway stays resumed', async () => {
    const h: SchedHarness = await startSched({
      jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' }), draft()],
      config: withProj(),
    })
    stops.push(() => h.stop())
    const svc = h.bridge.ctx.schedules
    const def = h.bridge.ctx.config.config.default_thread
    const id = PROJ.id
    const name = PROJ.name
    expect(svc?.sidecar.setThread('bg-job', id)).toBe(true)
    expect(svc?.sidecar.setThread('daily-digest', id)).toBe(true) // a session job: the live path already falls back
    const paused = async (job: string) => (await svc?.refresh(true))?.schedules.find((s) => s.id === job)?.paused
    expect(await paused('bg-job')).toBe(false)

    archive(h, id)
    await svc?.refresh(true)
    await eventually(async () => expect(await paused('bg-job')).toBe(true))
    expect(await paused('daily-digest')).toBe(false)
    const notices = () =>
      repliesIn(h, def)
        .filter((f) => f.message.author === 'system' && (f.message.text ?? '').includes('is archived'))
        .map((f) => f.message.text)
    await eventually(() => expect(notices().length).toBe(1))
    expect(notices()).toEqual([
      `Scheduled job "Background" posts its results to "${name}", which is archived, so it is paused. Unarchive the thread or give the job another thread in Schedules, then resume it. If you resume it as it is, its results go to "${h.bridge.ctx.config.thread(def)?.name}".`,
    ])
    expect(repliesIn(h, id)).toEqual([])

    // the owner resumes it without changing anything: that is their call, and it is not paused or announced again
    const markAt = () => svc?.sidecar.all.notified[`archived-thread|bg-job|${id}`] as number
    const first = markAt()
    h.box.api(['pause'], { scope: { id: 'bg-job' }, paused: false })
    await h.advance(60_000) // ordinary refreshes with the job resumed: it is not paused or announced again
    expect(await paused('bg-job')).toBe(false)
    // A day later (past the mark's 24 h renewal). Every refresh in between finds the mark and does nothing, so the clock jumps
    // and the refresh below is the one that renews it. Stepping the 26 h through a live bridge took ~2,300 ping round trips.
    h.clock.set(h.clock.now() + 26 * 3600_000)
    await svc?.refresh(true)
    expect(await paused('bg-job')).toBe(false)
    expect(notices().length).toBe(1)
    // the mark is renewed while the thread stays archived, so the sidecar's 8-day prune cannot bring the pause back
    expect(markAt()).toBeGreaterThan(first)
  })

  test(
    'a job whose result thread was deleted is paused like an archived one, and says so',
    async () => {
      const h: SchedHarness = await startSched({
        jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })],
        config: withProj(true),
      })
      stops.push(() => h.stop())
      const svc = h.bridge.ctx.schedules
      const def = h.bridge.ctx.config.config.default_thread
      expect(svc?.sidecar.setThread('bg-job', PROJ.id)).toBe(true)
      // the thread is deleted (left out of the list); the sidecar still names its id
      h.bridge.ctx.config.update((c) => ({
        ...c,
        threads: c.threads.filter((x) => x.id !== PROJ.id),
        deleted_threads: [PROJ.id],
      }))
      const paused = async () => (await svc?.refresh(true))?.schedules.find((s) => s.id === 'bg-job')?.paused
      await eventually(async () => expect(await paused()).toBe(true))
      const notices = () =>
        repliesIn(h, def)
          .filter((f) => f.message.author === 'system' && (f.message.text ?? '').includes('was deleted'))
          .map((f) => f.message.text ?? '')
      await eventually(() => expect(notices().length).toBe(1))
      expect(notices()[0]).toContain(
        'posts its results to a thread that was deleted, so it is paused. Give the job another thread',
      )
    },
    t(60_000),
  )

  test(
    'a job bound to a thread that is merely missing from the config (not deleted) is not paused',
    async () => {
      const h: SchedHarness = await startSched({
        jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })],
        config: withProj(true),
      })
      stops.push(() => h.stop())
      const svc = h.bridge.ctx.schedules
      expect(svc?.sidecar.setThread('bg-job', PROJ.id)).toBe(true)
      // gone from the config with no deleted_threads entry: a hand edit or a reset, not the owner's Delete
      h.bridge.ctx.config.update((c) => ({ ...c, threads: c.threads.filter((x) => x.id !== PROJ.id) }))
      const paused = async () => (await svc?.refresh(true))?.schedules.find((s) => s.id === 'bg-job')?.paused
      expect(await paused()).toBe(false)
      await sleep(t(300))
      expect(await paused()).toBe(false)
      const def = h.bridge.ctx.config.config.default_thread
      expect(repliesIn(h, def).filter((f) => (f.message.text ?? '').includes('no longer exists'))).toEqual([])
    },
    t(60_000),
  )

  test(
    'a pause the scheduler refused is tried again on later refreshes, and the owner hears of the failure once',
    async () => {
      const refuse = { on: true, calls: 0 }
      const h: SchedHarness = await startSched({
        jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })],
        config: withProj(),
        wrapAdapter: (a) => {
          const set = a.setPaused.bind(a)
          a.setPaused = async (...args) => {
            refuse.calls++
            if (refuse.on) throw new AdapterError('timeout', 'the scheduler did not answer')
            return set(...args)
          }
          return a
        },
      })
      stops.push(() => h.stop())
      const svc = h.bridge.ctx.schedules
      const def = h.bridge.ctx.config.config.default_thread
      expect(svc?.sidecar.setThread('bg-job', PROJ.id)).toBe(true)
      const paused = async () => (await svc?.refresh(true))?.schedules.find((s) => s.id === 'bg-job')?.paused
      const notices = () =>
        repliesIn(h, def)
          .filter((f) => f.message.author === 'system' && (f.message.text ?? '').includes('is archived'))
          .map((f) => f.message.text ?? '')
      expect(await paused()).toBe(false)

      archive(h, PROJ.id)
      await svc?.refresh(true)
      await eventually(() => expect(notices().length).toBe(1))
      expect(notices()[0]).toContain('could not be paused')
      // still refused: it is tried again each refresh, and says nothing more
      const tried = refuse.calls
      h.clock.set(h.clock.now() + 61_000) // past the first wait
      await svc?.refresh(true)
      expect(refuse.calls).toBe(tried + 1)
      expect(notices().length).toBe(1)
      expect(await paused()).toBe(false) // a refresh inside the next wait does not try
      expect(refuse.calls).toBe(tried + 1)

      // the scheduler is back: the next refresh pauses it, and that is said once
      refuse.on = false
      h.clock.set(h.clock.now() + 121_000)
      await svc?.refresh(true)
      await eventually(async () => expect(await paused()).toBe(true))
      await eventually(() => expect(notices().length).toBe(2))
      expect(notices()[1]).toContain('so it is paused')
      await svc?.refresh(true)
      expect(notices().length).toBe(2)
    },
    t(60_000),
  )

  describe('a pause that keeps failing', () => {
    const MIN = 60_000
    /** A job of an archived thread whose pause the scheduler refuses with `fail()`; the notices and attempts are counted. */
    async function failing(fail: () => Error) {
      const calls: number[] = []
      const h: SchedHarness = await startSched({
        jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })],
        config: withProj(),
        wrapAdapter: (a) => {
          a.setPaused = async () => {
            calls.push(h.clock.now())
            throw fail()
          }
          return a
        },
      })
      stops.push(() => h.stop())
      const svc = h.bridge.ctx.schedules
      const def = h.bridge.ctx.config.config.default_thread
      expect(svc?.sidecar.setThread('bg-job', PROJ.id)).toBe(true)
      archive(h, PROJ.id)
      await svc?.refresh(true)
      const notices = () =>
        repliesIn(h, def).filter((f) => (f.message.text ?? '').includes('could not be paused')).length
      /** The clock moves `ms` on, then one refresh. */
      const later = async (ms: number) => {
        h.clock.set(h.clock.now() + ms)
        svc?.sidecar.prune(h.clock.now()) // as at a bridge start: marks over 8 days old go
        await svc?.refresh(true)
      }
      return { calls, notices, later }
    }

    test(
      'a timeout or a failed run is tried again at doubling spacing, not on every refresh',
      async () => {
        const f = await failing(() => new AdapterError('timeout', 'the scheduler did not answer'))
        expect(f.calls).toHaveLength(1)
        await f.later(30_000)
        expect(f.calls).toHaveLength(1) // the first wait is a minute
        await f.later(31_000)
        expect(f.calls).toHaveLength(2)
        await f.later(MIN + 5_000)
        expect(f.calls).toHaveLength(2) // the second wait is two minutes
        await f.later(MIN)
        expect(f.calls).toHaveLength(3)
        for (let i = 0; i < 12; i++) await f.later(5 * 3600_000) // the wait stops growing at a few hours
        const gaps = f.calls.slice(1).map((at, i) => at - (f.calls[i] as number))
        expect(Math.max(...gaps)).toBeLessThanOrEqual(5 * 3600_000)
        expect(f.calls.length).toBeLessThan(3 + 12 + 1)
        expect(f.notices()).toBe(1)
      },
      t(90_000),
    )

    test(
      'a lasting refusal is not tried again, and the one notice stands',
      async () => {
        const f = await failing(() => new AdapterError('parse', 'the scheduler would not take it'))
        for (let i = 0; i < 6; i++) await f.later(30 * MIN)
        expect(f.calls).toHaveLength(1)
        expect(f.notices()).toBe(1)
      },
      t(90_000),
    )

    test(
      'the failure notice is not said again after the sidecar prune age',
      async () => {
        const f = await failing(() => new AdapterError('parse', 'the scheduler would not take it'))
        for (let i = 0; i < 4; i++) await f.later(3 * 24 * 3600_000) // 12 days, a refresh every three
        expect(f.notices()).toBe(1)
        const g = await failing(() => new AdapterError('exit', 'chronos pause failed'))
        for (let i = 0; i < 4; i++) await g.later(3 * 24 * 3600_000)
        expect(g.notices()).toBe(1)
      },
      t(90_000),
    )
  })
})
