import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AppConn, Conn } from '../../src/core/hub.ts'
import { watchRelayLoop } from '../../src/core/problems.ts'
import { createRelayServices, runtimeOf } from '../../src/core/runtime.ts'
import { createFakeServices, testEnv } from '../helpers/fake-services.ts'

it('pages large replies in order and names a step only if it took at least half the gap', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-'))
  const { db, clock } = createFakeServices()
  const services = createRelayServices({ env: testEnv({ DATA_DIR: dir }), db, clock })
  const { hub, store } = runtimeOf(services)
  let now = 0
  const schedule = vi.fn((_fn: () => void) => () => {})
  const tick = () => schedule.mock.lastCall?.[0]()
  const stop = watchRelayLoop(services, { read: () => ({ now, cpu: now }), schedule })
  onTestFinished(() => {
    vi.restoreAllMocks()
    stop()
    runtimeOf(services).stop()
    db.close()
    rmSync(dir, { recursive: true })
  })
  const ids = Array.from({ length: 8 }, (_, i) => String(i))
  for (const id of ids) {
    clock.advance(1)
    const message = { id, text: 'x'.repeat(135000), thread_id: id }
    store.appendEvent({ frame: { type: 'reply', id, message }, audience: 'app', threadId: id, countsUnread: true })
  }
  expect(Object.keys(store.lastEventAtByThread())).toEqual(ids)
  expect(store.unreadByThread()).toEqual(Object.fromEntries(ids.map((id) => [id, 1])))
  store.setReceipt('older', 'seen')
  const seen = vi.spyOn(store, 'seen')
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  store.steps.time('checking free space', () => (now += 3000))
  tick()
  const read = store.appEventsAfter.bind(store)
  store.appEventsAfter = (...args) => {
    now += pages.length === 0 ? 2500 : 500
    return read(...args)
  }
  const pages: Array<{ to_seq: number; more: boolean; frames: { id: string }[] }> = []
  const conn: Conn = { send: (s) => pages.push(JSON.parse(s)), close() {}, terminate() {} }
  const app = { conn, catchupSnapshot: true } as AppConn
  for (const _ of ids) hub['sendCatchup'](app, pages.at(-1)?.to_seq ?? 0)
  expect(seen).not.toHaveBeenCalled()
  expect(pages.flatMap((p) => p.frames.map((f) => f.id))).toEqual(ids)
  expect(pages.map((p) => p.more)).toEqual(ids.map((_, i) => i < ids.length - 1))
  tick()
  const report = (i: number) => store.outboxAll()[i]?.frame.problem
  expect(report(0)).toMatchObject({ message: expect.stringContaining('reading a page of messages (2500 ms)') })
  store.steps.time('checking free space', () => (now += 2499))
  now += 3501
  tick()
  expect(report(1)).toMatchObject({ message: expect.stringContaining('Look in the relay log') })
  store.sweep({ bufferMs: 3, dedupMs: 8 })
  expect(store.appFloor()).toBe(5)
  expect(store.appEventsAfter(0, 8).map((f) => f.id)).toEqual(ids.slice(4))
})
