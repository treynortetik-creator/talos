// Bug hunt 2026-11-10 #5: a post into an archived thread "succeeded" and vanished (the app leaves archived threads out of
// the list and the badges). The agent's posting tools now refuse it and name the default thread; a background job whose
// result thread is archived posts to the default thread, and the live bridge pauses that job once, with a notice.
import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Harness, startHarness } from '../helpers.ts'
import { draft, longTimeouts, startSched } from '../schedules/harness.ts'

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
  test('reply and attach refuse an archived thread and preserve its history', async () => {
    const h = await startHarness({ config: withProj() })
    stops.push(() => h.stop())
    const id = PROJ.id
    expect((await h.bridge.callTool('reply', { thread_id: id, text: 'before the archive' })).isError).toBeFalsy()
    archive(h, id)

    const r = await h.bridge.callTool('reply', { thread_id: id, text: 'late-reply' })
    expect(r.isError).toBe(true)
    const file = join(h.home, 'note.txt')
    writeFileSync(file, 'hello')
    const a = await h.bridge.callTool('attach', { thread_id: id, path: file })
    expect(a.isError).toBe(true)
    const stored = h.bridge.ctx.store.page({ thread_id: id, limit: 50 }).messages.map((m) => m.text)
    expect(stored).toEqual(['before the archive'])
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
    const live = await startSched({
      real: true,
      jobs: [draft({ id: 'bg-job', name: 'Background', runner: 'headless' })],
    })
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
})
