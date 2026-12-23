// @vitest-environment node
// A frame type or card kind this build does not know shows one plain "update the app" note instead of vanishing. A
// malformed frame of a KNOWN kind is still refused with no note. Runs on the replay harness: scripted socket, fake clock.
import { buildCard } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { UPDATE_NOTE } from '../src/lib/unknownFrames.ts'
import { type Run, readyFrame, START_ISO, srv, startRun, uid } from './replay/replay-harness.ts'

let run: Run | null = null
afterEach(() => {
  run?.stop()
  run = null
})

const card = (over: Record<string, unknown> = {}) =>
  buildCard(
    { id: uid('c_'), thread_id: 'general', title: 'Send the invoice to alex@example.com', ...over },
    new Date(START_ISO),
  )
/** What a newer peer sends: a well-formed card whose kind this build has never heard of. */
const futureCard = (kind = 'hologram', over: Record<string, unknown> = {}) => ({ ...card(over), kind })

async function online(r: Run, extra: Record<string, unknown> = {}) {
  r.sock().receive(readyFrame(extra))
  await r.settle()
}
const notes = (r: Run, thread = 'general') =>
  (r.client.store.getState().messages[thread] ?? []).filter((m) => m.author === 'system' && m.text === UPDATE_NOTE)
const cards = (r: Run) => r.client.store.getState().cards
const lastSeq = (r: Run) => r.client.store.getState().lastSeq

describe('an unknown card kind', () => {
  it('on the live path shows one note and no card', async () => {
    run = await startRun()
    await online(run)
    run.sock().receive(srv('card.create', { card: futureCard() }))
    await run.settle()
    expect(notes(run)).toHaveLength(1)
    expect(cards(run)).toHaveLength(0)
  })

  it('in ready.open_cards shows one note and keeps the known cards', async () => {
    run = await startRun()
    const known = card({ kind: 'email' })
    await online(run, { open_cards: [known, futureCard()] })
    expect(notes(run)).toHaveLength(1)
    expect(cards(run).map((c) => c.id)).toEqual([known.id])
  })

  it('is told apart from a malformed card of a known kind, which is refused with no note', async () => {
    run = await startRun()
    await online(run)
    const { title: _t, ...noTitle } = card({ kind: 'email' })
    run.sock().receive(srv('card.create', { card: noTitle }))
    const { title: _u, ...futureNoTitle } = futureCard()
    run.sock().receive(srv('card.create', { card: futureNoTitle }))
    run
      .sock()
      .receive(
        srv('catchup.batch', { from_seq: 1, to_seq: 2, frames: [srv('card.create', { card: noTitle })], more: false }),
      )
    await online(run, { open_cards: [noTitle] })
    expect(notes(run)).toHaveLength(0)
    expect(cards(run)).toHaveLength(0)
  })
})

describe('a thread id that is an Object.prototype name', () => {
  it('in a catch-up batch keeps lastSeq moving, for a known frame and an unknown one', async () => {
    run = await startRun()
    await online(run)
    const msg = (id: string, thread: string) => ({
      id,
      thread_id: thread,
      author: 'agent',
      kind: 'text',
      text: 'Hello Alex',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: START_ISO,
    })
    const stored = (f: Record<string, unknown>, seq: number) => ({ ...f, relay: { seq, received_at: START_ISO } })
    const frames = [
      stored(srv('reply', { message: msg(`m_${uid().slice(-26)}`, 'constructor') }), 2),
      stored(srv('no.such.frame', { thread_id: '__proto__' }), 3),
      stored(srv('card.create', { card: futureCard('hologram', { thread_id: 'constructor' }) }), 4),
    ]
    run.sock().receive(srv('catchup.batch', { from_seq: 1, to_seq: 4, frames, more: false }))
    await run.settle()
    expect(lastSeq(run)).toBe(4)
    expect(notes(run, 'general').length).toBeGreaterThan(0)
  })
})

describe('the note rules in detail', () => {
  it('an unknown live frame leaves lastSeq where it was', async () => {
    run = await startRun()
    await online(run)
    const before = lastSeq(run)
    run
      .sock()
      .receive({ ...srv('card.create', { card: futureCard() }), relay: { seq: before + 40, received_at: START_ISO } })
    run.sock().receive({ ...srv('no.such.frame', {}), relay: { seq: before + 41, received_at: START_ISO } })
    await run.settle()
    expect(notes(run).length).toBeGreaterThan(0)
    expect(lastSeq(run)).toBe(before)
  })
})
