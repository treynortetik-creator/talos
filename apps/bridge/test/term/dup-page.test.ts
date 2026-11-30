// The page's TermInput (apps/web) against the Mac's TermService, with a relay that duplicates a frame while the first copy is still
// being written: the page must show nothing as Not sent (the key landed), and the next key must go at the next n and land too.
// (The scratch repro of the review, kept as a test.)
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { b64urlEncode } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { TermInput } from '../../../web/src/features/terminal/remote/input.ts'
import { TermAudit } from '../../src/term/audit.ts'
import { TermService } from '../../src/term/service.ts'
import { fakeOpener } from './fake-source.ts'

const DEV = 'd_aaaaaaaaaaaaaaaaaaaa'
const ID = 'tm_01HXTEST000000000000009'
const tick = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

test('a relay-duplicated frame during a slow write: nothing is shown as Not sent, and the next key lands at the next n', async () => {
  const clock = fakeClock()
  const writes: string[] = []
  let release: () => void = () => {}
  let slow = true
  const toPage: Array<{ type: string; n?: number }> = []
  const svc = new TermService({
    clock,
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    send: (f) => (toPage.push(f as never), true),
    openSource: fakeOpener().open,
    audit: new TermAudit(new Database(':memory:')),
    sessionOf: () => 'agent',
    writeKeys: async (_s, _p, bytes) => {
      if (slow) await new Promise<void>((r) => (release = r))
      writes.push(new TextDecoder().decode(bytes))
      return true
    },
  })
  await svc.open({ term_id: ID, target: 'main', tier: 'type' }, DEV)
  await tick()
  let state = { waiting: 0, notSent: 0, maybe: 0, rateLimited: false }
  let broken = 0
  const page = new TermInput({
    send: async (n, bytes) => {
      const f = { term_id: ID, n, bytes_b64: b64urlEncode(bytes) }
      void svc.input(f, DEV)
      // the relay's duplicate of frame 1: the Mac's seen-id check refuses it (inbound-term.ts calls refusedInput)
      if (n === 1) svc.refusedInput(ID, DEV)
      return { done() {} }
    },
    onState: (s) => {
      state = s
    },
    onStalled: () => {},
    onBroken: () => void broken++,
    setTimer: () => 0,
    clearTimer: () => {},
  })
  const deliver = () => {
    for (const f of toPage.splice(0)) if (f.type === 'term.input_ack') page.ack(f.n as number)
  }
  page.type(new TextEncoder().encode('y'))
  await tick()
  deliver()
  expect(state.notSent).toBe(0) // the duplicate's answer did not arrive while the write was pending
  expect(broken).toBe(0)
  slow = false
  release()
  await tick()
  // the next key is typed BEFORE the Mac's acks reach the page (so frame 2 is in flight when a late duplicate answer would arrive)
  page.type(new TextEncoder().encode('n'))
  deliver() // the write's ack (and any answer that waited behind it) reaches the page now
  await tick()
  deliver()
  await tick()
  deliver()
  expect(writes).toEqual(['y', 'n'])
  expect(state).toEqual({ waiting: 0, notSent: 0, maybe: 0, rateLimited: false })
  expect(broken).toBe(0)
})
