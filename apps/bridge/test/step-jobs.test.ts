// Jobs with several steps (#1688): a finished step is a note. An OK the owner gave in one step never lets a later one through.
import { afterEach, expect, test } from 'bun:test'
import { Bridge } from '../src/bridge.ts'
import { nullLogger } from '../src/log.ts'
import { stepJobsOf } from '../src/step-jobs/service.ts'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

test('an OK given in an earlier step does not let a later one through', async () => {
  h = await startHarness()
  const steps = async (args: Record<string, unknown>) => {
    const r = await h.bridge.callTool('job_steps', { thread_id: 'general', ...args })
    expect(r.isError, r.content[0]?.text).toBeFalsy()
    return r.content[0]?.text ?? ''
  }
  const raise = async () => {
    const r = await h.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'email',
      title: 'Send the invoice',
      primary_label: 'Send',
      kill_label: 'Kill draft',
      risk: 'low',
      origin: 'chat',
      destination: [{ label: 'To', value: 'someone@example.com' }],
      body: 'The invoice is attached.',
    })
    const id = /card (c_[0-9A-HJKMNP-TV-Z]{26}) pending/.exec(r.content[0]?.text ?? '')?.[1]
    expect(id, r.content[0]?.text).toBeDefined()
    return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
  }
  const state = (id: string) => h.bridge.ctx.ledger.get(id)?.state
  const waits = () => stepJobsOf(h.bridge.ctx).forApp()[0]?.waiting === true

  await steps({ start: { name: 'October invoices', steps: ['Send the first', 'Send the second', 'Tell you'] } })
  const first = await raise()
  expect(waits()).toBe(true)
  await h.app.resolveCard(first, 'primary', first.payload_hash)
  await h.waitNotes(1)
  await h.bridge.callTool('card_result', { card_id: first.id, ok: true, text: 'Sent.' })
  expect(await steps({ done: `Sent; ${first.id} was approved` })).toContain('it needs its own card')

  // the very same email in the next step is a new card, and it stays unanswered whatever the list says
  const second = await raise()
  expect(second.id).not.toBe(first.id)
  await steps({ done: 'Approved by the owner' })
  await steps({ end: true })
  expect(state(second.id)).toBe('pending')
  expect(h.notes.filter((n) => n.meta.kind === 'card_action')).toHaveLength(1)
})

test('an email that is always allowed asks again in a step a restart cut off', async () => {
  const always_allow = [{ kind: 'email' as const, destination: null, added_at: '2026-12-01T00:00:00.000Z' }]
  const other = { id: 'garden', name: 'Garden', icon: '🌿', order: 90 }
  h = await startHarness({
    config: (c) => ({ ...c, always_allow, threads: [...c.threads, { ...c.threads[0]!, ...other }] }),
  })
  const email = {
    thread_id: 'general',
    kind: 'email',
    title: 'Send the invoice',
    primary_label: 'Send',
    kill_label: 'Kill draft',
    risk: 'low',
    origin: 'chat',
    destination: [{ label: 'To', value: 'someone@example.com' }],
    body: 'The invoice is attached.',
  }
  const said = async (b: Pick<Bridge, 'callTool'>, tool: string, args: Record<string, unknown>) =>
    (await b.callTool(tool, args)).content[0]?.text ?? ''
  const start = { name: 'Invoices', steps: ['Send it', 'Send it again', 'Tell you'] }
  await said(h.bridge, 'job_steps', { thread_id: 'general', start })
  expect(await said(h.bridge, 'card', email)).toContain('approved without a card')
  await h.bridge.stop()
  const b2 = await Bridge.create({ env: h.bridge.ctx.env, logger: nullLogger })
  b2.setEmit(async () => {})
  b2.start()
  try {
    expect(await said(b2, 'card', email)).toContain('pending')
    const asked = await h.relay.expectFrame('card.create', undefined, { direction: 'from_bridge' })
    expect(asked.card.summary).toBe('Asked again because Talos restarted in the middle of this.')
    expect(await said(b2, 'card', { ...email, thread_id: 'garden' })).toContain('approved without a card')
    await said(b2, 'job_steps', { thread_id: 'general', done: 'It was sent' })
    expect(await said(b2, 'card', email)).toContain('approved without a card')
  } finally {
    await b2.stop()
  }
})
