// The terminal view of an SDK thread (SDK W4, ticket 188): the open asks the flip controller to put the thread on the CLI, waits for the pane
// the existing switch starts (bounded), and tells the controller when a view of that thread is touched or the last one closes.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { Frame } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { FLIP_WAIT_MS, TERMINAL_TICK_MS, TermService } from '../../src/term/service.ts'
import { FakeSource } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
let n = 0
const termId = () => `tm_01HXFLIP${String(++n).padStart(15, '0')}`
type Out = Record<string, unknown> & { type: string }
let clock: FakeClock
let sent: Out[]
let calls: string[]
let paneUp: boolean
let flipResult: 'flipped' | 'native'
let svc: TermService

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  clock = fakeClock()
  sent = []
  calls = []
  paneUp = false
  flipResult = 'flipped'
  svc = new TermService({
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    send: (f: Frame) => {
      sent.push(f as unknown as Out)
      return true
    },
    openSource: async () => (paneUp ? new FakeSource() : { error: 'no_pane' as const }),
    audit: new TermAudit(new Database(':memory:')),
    sessionOf: (t) => `t-${t}`,
    flip: {
      open: (t) => {
        calls.push(`open:${t}`)
        return flipResult
      },
      touch: (t) => void calls.push(`touch:${t}`),
      released: (t) => void calls.push(`released:${t}`),
      tick: () => void calls.push('tick'),
    },
  })
})

const types = () => sent.map((f) => f.type)

describe('opening a terminal on an sdk thread', () => {
  test('flips, waits for the pane the switch starts, then opens the view', async () => {
    const id = termId()
    const p = svc.open({ term_id: id, target: 'trip' }, DEV)
    await settle()
    expect(calls).toEqual(['tick', 'open:trip'])
    expect(types()).toEqual([]) // no answer yet: the page is still waiting
    for (let t = 0; t < 3; t++) {
      clock.advance(1_000)
      await settle()
    }
    paneUp = true // the pane engine has started the pane
    clock.advance(1_000)
    await settle()
    await p
    expect(types()[0]).toBe('term.opened')
    expect(svc.viewCount()).toBe(1)
  })

  test('a pane that does not come in time ends the open with `switching`, and the flip is left to its own deadline', async () => {
    const id = termId()
    const p = svc.open({ term_id: id, target: 'trip' }, DEV)
    for (let t = 0; t < FLIP_WAIT_MS + 3_000; t += 1_000) {
      clock.advance(1_000)
      await settle()
    }
    await p
    expect(sent.at(-1)).toMatchObject({ type: 'term.closed', term_id: id, why: 'switching' })
    expect(calls).toEqual(['tick', 'open:trip'])
    expect(svc.viewCount()).toBe(0)
  })

  test('a thread that is cli of its own opens at once, with no wait', async () => {
    flipResult = 'native'
    paneUp = true
    await svc.open({ term_id: termId(), target: 'trip' }, DEV)
    expect(types()[0]).toBe('term.opened')
  })

  test('a native thread with no pane is `no_pane` at once (no wait)', async () => {
    flipResult = 'native'
    const id = termId()
    await svc.open({ term_id: id, target: 'trip' }, DEV)
    expect(sent.at(-1)).toMatchObject({ why: 'no_pane' })
  })

  test('the page leaving during the wait opens nothing, and the controller keeps its record (a dropped connection is no close)', async () => {
    const id = termId()
    const p = svc.open({ term_id: id, target: 'trip' }, DEV)
    await settle()
    svc.viewerGone(id, 'socket_closed')
    paneUp = true
    clock.advance(1_000)
    await p
    expect(svc.viewCount()).toBe(0)
    expect(calls).not.toContain('released:trip')
  })
})

describe('what the controller hears', () => {
  async function opened() {
    paneUp = true
    const id = termId()
    await svc.open({ term_id: id, target: 'trip' }, DEV)
    calls.length = 0
    return id
  }

  test('a word from the page is a touch', async () => {
    const id = await opened()
    svc.ack(id, 0)
    expect(calls).toContain('touch:trip')
  })

  test('the owner closing the view releases the thread', async () => {
    const id = await opened()
    svc.close(id, DEV)
    expect(calls).toEqual(['released:trip'])
  })

  test('with two views on the thread, only the last close releases it', async () => {
    const a = await opened()
    const b = termId()
    await svc.open({ term_id: b, target: 'trip' }, DEV)
    calls.length = 0
    svc.close(a, DEV)
    expect(calls).not.toContain('released:trip')
    svc.close(b, DEV)
    expect(calls).toContain('released:trip')
  })

  test('a dropped connection, the Mac going offline, a revoke and a bridge stop keep the record: the deadline decides', async () => {
    const a = await opened()
    svc.viewerGone(a, 'socket_closed')
    expect(calls).not.toContain('released:trip')
    await opened()
    svc.endAll('mac_offline', false)
    expect(calls).not.toContain('released:trip')
    await opened()
    svc.endDevice(DEV)
    expect(calls).not.toContain('released:trip')
    await opened()
    svc.stopAll()
    expect(svc.viewCount()).toBe(0)
    expect(calls).not.toContain('released:trip')
  })

  test('the view timing out releases it too', async () => {
    await opened()
    clock.advance(10 * 60_000 + 1)
    expect(calls).toContain('released:trip')
  })
})

describe('the return timer is read from the controller, never kept only in memory', () => {
  test('the controller is ticked at once (a restarted bridge) and every TERMINAL_TICK_MS, until the service stops', () => {
    expect(calls).toEqual(['tick'])
    clock.advance(TERMINAL_TICK_MS)
    expect(calls).toEqual(['tick', 'tick'])
    svc.stopAll()
    clock.advance(TERMINAL_TICK_MS * 3)
    expect(calls).toEqual(['tick', 'tick'])
  })
})

test('Main keeps the pane until its last viewer closes', async () => {
  paneUp = true
  const first = termId(),
    second = termId()
  await svc.open({ term_id: first, target: 'main' }, DEV)
  await svc.open({ term_id: second, target: 'main' }, DEV)
  svc.ack(first, 0)
  expect(calls).toContain('touch:main')
  svc.close(first, DEV)
  expect(calls).not.toContain('released:main')
  svc.close(second, DEV)
  expect(calls).toContain('released:main')
})
