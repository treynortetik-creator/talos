// The relay refuses a live reply just as the Mac's database stops taking writes: once it can be written the reply leaves the
// history, and the agent and the owner are told once.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { t } from '@talos-app/testkit'
import type { LiveTransport } from '../src/transport.ts'
import { type Harness, sleep, startHarness, systemNotices, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness
afterEach(() => h?.stop())

const store = () => h.bridge.ctx.store
const live = () => h.bridge.ctx.transport as LiveTransport
const dropsTold = (id: string) => h.notes.filter((n) => JSON.stringify(n).includes(`outbox-drop-${id}`)).length
/** Polls of the outbox, each given time for the relay's answer. The number covers a queue that waits longer after each failure. */
async function passes(n: number) {
  for (let i = 0; i < n; i++) {
    live().flushOutbox({ idleOnly: true })
    await sleep(5)
  }
}

test('a live reply the relay refuses as the store goes read-only leaves the history once it recovers, and is told once', async () => {
  let refuse = false
  let stopStore = true
  h = await startHarness({
    relay: {
      rejectBridgeFrame: (f) => {
        if (!refuse || f.type !== 'reply' || !JSON.stringify(f).includes('Refuse me')) return undefined
        if (stopStore) store().db.exec('PRAGMA query_only=ON')
        return { code: 'bad_frame', message: 'no' }
      },
    },
  })
  const http = (live() as unknown as { http: { post: () => Promise<never> } }).http
  http.post = () => Promise.reject(new Error('no route to the relay'))
  refuse = true
  const res = await h.bridge.callTool('reply', { thread_id: 'general', text: 'Refuse me.' })
  const id = /m_[0-9A-Z]{26}/.exec(res.content[0]?.text ?? '')?.[0] as string
  expect(res.content[0]?.text).toContain('queued')
  const frame = store().outboxList()[0]
  expect(frame?.json).toContain(id)
  const frameId = frame?.id as string
  expect(dropsTold(frameId)).toBe(0)
  expect(store().getMessage(id)).toBeDefined()
  stopStore = false
  store().db.exec('PRAGMA query_only=OFF')
  await passes(40)
  await waitFor(() => dropsTold(frameId) > 0, 3000, 'the drop notice')
  await passes(40)
  expect(dropsTold(frameId)).toBe(1)
  expect(store().getMessage(id)).toBeUndefined()
  expect(store().outboxGet(frameId)).toBeUndefined()
  expect(systemNotices(h).filter((x) => x.includes('Refuse me'))).toHaveLength(1)
})
