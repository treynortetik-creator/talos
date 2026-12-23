// #2439: a job changed outside the app can LOSE its last event trigger, and the approval must say that events no longer start it.
// On the Chronos in THIS checkout (apps/chronos, the one installs run) in a temp HOME; nothing is stubbed.
import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Card, type CardT, ChronosApproved } from '@talos-app/protocol'
import { runCli } from '../../src/cli.ts'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h: SchedHarness | undefined
let loose: ChronosBox | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  loose?.dispose()
  loose = undefined
})

type Rec = Record<string, unknown>
const GONE = 'This job no longer starts on events'
const FILE = { type: 'file', path: '/tmp/drop-box' }
const EVERY_KIND = [
  FILE,
  { type: 'gmail', query: 'is:unread' },
  { type: 'github', repo: 'octo/hello', event: 'pr' },
  { type: 'webhook' },
]

/** Another process writes jobs.json; a key set to undefined is removed. */
function edit(box: ChronosBox, set: Rec) {
  const file = join(box.home, '.config', 'chronos', 'jobs.json')
  const jobs = JSON.parse(readFileSync(file, 'utf8')) as Rec[]
  Object.assign(jobs[0] as Rec, set)
  writeFileSync(file, JSON.stringify(jobs))
}
const row = (box: ChronosBox) =>
  box.api<{ schedules: Array<{ id: string; content_hash: string; changed_outside: boolean }> }>(['snapshot'])
    .schedules[0] as { id: string; content_hash: string; changed_outside: boolean }

/** A job the owner approved with `approved` in its record. */
function approvedBox(approved: Rec): ChronosBox {
  const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ runner: 'headless' }))
  edit(box, approved)
  const s = row(box)
  if (s.changed_outside) box.change({ op: 'adopt', id: s.id, content_hash: s.content_hash })
  expect(row(box).changed_outside).toBe(false)
  return box
}
/** That job after `change` was made outside the app: the card the owner gets. */
async function reviewCard(approved: Rec, change: Rec): Promise<CardT> {
  const box = approvedBox(approved)
  h = await startSched({ box })
  edit(box, change)
  const s = row(box)
  expect(s.changed_outside).toBe(true)
  await h.app.patchSchedule({ op: 'adopt', id: s.id, content_hash: s.content_hash } as never, 'general')
  const { card } = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  expect(Card.safeParse(card).success).toBe(true)
  return card
}
const runs = (c: CardT) => c.destination.find((d) => d.label === 'Runs')?.value

for (const t of EVERY_KIND)
  test(`the last trigger (${t.type}) was removed: the card says events no longer start the job`, async () => {
    const card = await reviewCard({ triggers: [t] }, { triggers: undefined })
    expect(card.body).toContain(`${GONE}: the approved version had 1 event trigger`)
    expect(runs(card)).toBe('Every day at 7:30 AM')
  })

test('an events-only job that lost its last trigger: the card says nothing starts it by itself', async () => {
  const card = await reviewCard({ clock: false, triggers: [{ type: 'webhook' }] }, { triggers: undefined })
  expect(card.body).toContain(GONE)
  expect(card.body).toContain('nothing starts it by itself')
  expect(runs(card)).toBe(
    'On events only (clock schedule off), but it has no event triggers: nothing starts it by itself',
  )
})

test('a job that never had a trigger, and one that keeps a trigger, do not say it', async () => {
  const never = await reviewCard({}, { model: 'opus' })
  expect(never.body).not.toContain('no longer starts on events')
  await h?.stop()
  const kept = await reviewCard({ triggers: [FILE, { type: 'webhook' }] }, { triggers: [FILE] })
  expect(kept.body).not.toContain('no longer starts on events')
})

/** `talos-app schedules adopt` on this box, every question answered with `answer`: its exit code and what it said, in order. */
async function adoptCli(box: ChronosBox, answer: 'y' | 'n') {
  const said: string[] = []
  const io = {
    out: (l: string) => said.push(l),
    err: (l: string) => said.push(l),
    prompt: async (q: string) => {
      said.push(q)
      return answer
    },
    sleep: async () => {},
    now: () => Date.now(),
  }
  const env = { TALOS_APP_HOME: '/nonexistent', TALOS_APP_CHRONOS_BIN: box.bin, PATH: process.env.PATH, HOME: box.home }
  return { code: await runCli(['schedules', 'adopt'], io, env), said }
}

test('talos-app schedules adopt says it before it asks', async () => {
  const box = approvedBox({ triggers: [FILE] })
  loose = box
  edit(box, { triggers: undefined })
  const { code, said } = await adoptCli(box, 'n')
  expect(code).toBe(0)
  const line = said.findIndex((l) => l.includes(GONE))
  expect(line).toBeGreaterThan(-1)
  expect(line).toBeLessThan(said.findIndex((l) => l.startsWith('Approve ')))
})

// The line is only advice. `schedules adopt` is also how a damaged approved record gets repaired, so one must never stop it.
const DAMAGED: Array<[string, (rec: Rec) => string]> = [
  ['no prompt', ({ prompt: _, ...rec }) => JSON.stringify(rec)],
  ['a prompt that is no text', (rec) => JSON.stringify({ ...rec, prompt: 7 })],
  ['no guard', ({ guard: _, ...rec }) => JSON.stringify(rec)],
  ['a bad time', (rec) => JSON.stringify({ ...rec, approved_at: 'yesterday' })],
  ['an unknown via', (rec) => JSON.stringify({ ...rec, via: 'elsewhere' })],
  ['a bad content hash', (rec) => JSON.stringify({ ...rec, content_hash: 'nope' })],
  ['an extra key', (rec) => JSON.stringify({ ...rec, extra: 1 })],
  ['a list', () => '[]'],
  ['not JSON', () => '{'],
]
for (const [what, damage] of DAMAGED)
  test(`schedules adopt still asks, approves and switches when the approved record is damaged: ${what}`, async () => {
    const box = approvedBox({ triggers: [FILE] })
    loose = box
    edit(box, { triggers: undefined })
    const { id } = row(box)
    const file = join(box.home, '.chronos', 'state', 'approved', `${id}.json`)
    writeFileSync(file, damage(JSON.parse(readFileSync(file, 'utf8')) as Rec))
    const { code, said } = await adoptCli(box, 'y')
    expect(said.filter((l) => l.startsWith('Approve '))).toHaveLength(1)
    expect(code).toBe(0)
    expect(said.join('\n')).toContain('1 approved.')
    expect(row(box).changed_outside).toBe(false)
    // the record is whole again
    expect(ChronosApproved.parse(box.api(['approved', id]))?.content_hash).toBe(row(box).content_hash)
  })
