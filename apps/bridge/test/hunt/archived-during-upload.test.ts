import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Harness, startHarness, tempHome } from '../helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

const PROJ = {
  id: 'projb',
  name: 'Proj B',
  icon: '\u{1F4C1}',
  kind: 'fixed',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}
type Cfg = NonNullable<NonNullable<Parameters<typeof startHarness>[0]>['config']>
const withProj: Cfg = (c) => ({ ...c, threads: [...c.threads, PROJ as (typeof c.threads)[number]] })
const archive = (id: string) =>
  h.bridge.ctx.config.update((c) => ({
    ...c,
    threads: c.threads.map((t) => (t.id === id ? { ...t, archived: true } : t)),
  }))
const archiveDuringUpload = () => {
  const media = h.bridge.ctx.media
  const upload = media.upload.bind(media)
  media.upload = async (...args) => {
    const ref = await upload(...args)
    archive(PROJ.id)
    return ref
  }
}
const repliesIn = (id: string) => h.relay.rec.of('reply', 'from_bridge').filter((f) => f.message.thread_id === id)

test('reply with a file: a thread archived during the upload gets no message', async () => {
  h = await startHarness({ config: withProj })
  const path = join(tempHome('reply-upload-'), 'report.txt')
  writeFileSync(path, 'Report')
  archiveDuringUpload()
  const r = await h.bridge.callTool('reply', { thread_id: PROJ.id, text: 'Here is the report', files: [path] })
  expect(h.bridge.ctx.config.thread(PROJ.id)?.archived).toBe(true)
  expect({ refused: r.isError === true, sent: repliesIn(PROJ.id).length }).toEqual({ refused: true, sent: 0 })
})

test('card with an attachment: a thread archived during the upload gets no pending card', async () => {
  h = await startHarness({ config: withProj })
  const path = join(tempHome('card-upload-'), 'draft.txt')
  writeFileSync(path, 'Draft')
  archiveDuringUpload()
  const r = await h.bridge.callTool('card', {
    thread_id: PROJ.id,
    kind: 'generic',
    title: 'Review draft',
    primary_label: 'Approve',
    kill_label: 'Dismiss',
    risk: 'low',
    origin: 'chat',
    attachments: [path],
  })
  const pending = h.bridge.ctx.ledger.list('pending').filter((row) => row.thread_id === PROJ.id)
  expect({ refused: r.isError === true, pending: pending.length }).toEqual({ refused: true, pending: 0 })
})

test('publish_page: a thread archived while the page is sent gets no thread row', async () => {
  h = await startHarness({ config: withProj })
  const http = h.bridge.ctx.http
  const request = http.request.bind(http)
  http.request = async (...args) => {
    const res = await request(...args)
    archive(PROJ.id)
    return res
  }
  const r = await h.bridge.callTool('publish_page', { thread_id: PROJ.id, title: 'Rota', html: '<p>x</p>' })
  expect({ rows: repliesIn(PROJ.id).length, text: r.content[0]?.text?.includes('not posted') ?? false }).toEqual({
    rows: 0,
    text: true,
  })
})
