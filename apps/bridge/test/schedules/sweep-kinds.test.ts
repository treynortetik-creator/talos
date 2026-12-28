// The start-up sweep (failStuckCards) ends only the cards no other service ends after a restart (#2150). Every other bridge-made card has
// its own recovery, which knows what may be true; the sweep must leave it, whatever kind it is.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { bindingFrom, CARD_KINDS, type CardT, newId, payloadHash } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { isRuleAskCard } from '../../src/action-rule-asks.ts'
import { eventually, type Harness, startHarness } from '../helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** A bridge-made card the owner approved and a crash left on `resolved`. */
function leftover(x: Harness, kind: CardT['kind'], payload: unknown = { v: 1 }): string {
  const now = Date.now()
  const card = {
    id: newId('c'),
    thread_id: 'general',
    kind,
    title: `A ${kind} card`,
    destination: [{ label: 'To', value: 'somewhere' }],
    body_format: 'plain',
    fields: [],
    attachments: [],
    primary_label: 'Approve',
    kill_label: 'Kill it',
    allow_edit: false,
    allow_revise: false,
    risk: 'high',
    origin: 'chat',
    payload,
    payload_hash: '',
    state: 'pending',
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 3600_000).toISOString(),
  } as CardT
  card.payload_hash = payloadHash(bindingFrom(card))
  const { ledger } = x.bridge.ctx
  ledger.create(card, 'bridge')
  const out = ledger.resolve(
    { card_id: card.id, action: 'primary', payload_hash: card.payload_hash, ts: new Date(now).toISOString() },
    now,
  )
  expect(out.ok).toBe(true)
  return card.id
}
const updatesOf = (x: Harness, id: string) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.update' && f.raw.card_id === id)
    .map((f) => [f.raw.state, (f.raw.result as { text?: string } | undefined)?.text])

test('of every card kind, only schedule, app_action and an old undo card are ended, each in its own words', async () => {
  h = await startHarness()
  const x = h
  const ids = new Map(CARD_KINDS.map((k) => [k, leftover(x, k)]))
  await x.bridge.ctx.schedules?.failStuckCards()
  const failed = [...ids].filter(([, id]) => x.bridge.ctx.ledger.get(id)?.state === 'failed').map(([k]) => k)
  expect(failed.sort()).toEqual(['app_action', 'schedule', 'undo'])
  await eventually(() => expect(failed.filter((k) => !updatesOf(x, ids.get(k) as string).length)).toEqual([])) // the bridge's own sweep at start may still be sending one
  for (const [kind, id] of ids) if (!failed.includes(kind)) expect(updatesOf(x, id), kind).toEqual([])
  expect(updatesOf(x, ids.get('schedule') as string)).toEqual([
    ['failed', 'The bridge restarted while saving this. Check it in Schedules, then ask again.'],
  ])
  expect(updatesOf(x, ids.get('app_action') as string)).toEqual([
    ['failed', 'Talos restarted before this finished. It may not have run. Check before asking again.'],
  ])
  expect(updatesOf(x, ids.get('undo') as string)).toEqual([
    ['failed', 'Undo was removed from Talos before this finished. Check the folder.'],
  ])
})

test('an "Allow once" rule card left by a crash is ended by its own recovery, not told to check Schedules', async () => {
  h = await startHarness()
  const x = h
  const id = leftover(x, 'push', { v: 1, action_rule: { rule: 'push-to-main', key: 'k', kind: 'push' } })
  const row = x.bridge.ctx.ledger.get(id)
  expect(row && isRuleAskCard(row.binding)).toBe(true)
  await x.bridge.ctx.schedules?.failStuckCards()
  expect(x.bridge.ctx.ledger.get(id)?.state).toBe('resolved')
  await x.bridge.ctx.actionRuleAsks?.recover()
  expect(x.bridge.ctx.ledger.get(id)?.state).toBe('failed')
  const said = updatesOf(x, id)
  expect(said).toHaveLength(1)
  expect(String(said[0]?.[1])).not.toContain('Schedules')
})
