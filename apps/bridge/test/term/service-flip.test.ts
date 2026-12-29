// The terminal view of an SDK thread (SDK W4, ticket 188): the open asks the flip controller to put the thread on the CLI, waits for the pane
// the existing switch starts (bounded), and tells the controller when a view of that thread is touched or the last one closes.
import { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { Frame } from '@talos-app/protocol'
import { type FakeClock, fakeClock } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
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

describe('what the controller hears', () => {
  async function opened() {
    paneUp = true
    const id = termId()
    await svc.open({ term_id: id, target: 'trip' }, DEV)
    calls.length = 0
    return id
  }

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
})
