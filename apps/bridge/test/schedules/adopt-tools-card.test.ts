// #1765: the review card for a job whose tools were widened outside the app, on the Chronos in THIS checkout (apps/chronos, the one
// installs run) in a temp HOME. Nothing is stubbed: Chronos writes its approval record, the edit lands in jobs.json, and the bridge
// reads Chronos's own `approved` answer and draws the card.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CAN_ACT_WORDS, Card, type CardT, TOOLS_UNKNOWN_WARNING, WIDENED_WARNING } from '@talos-app/protocol'
import { ChronosBox, draft, longTimeouts, MON_0700_EDT, REPO, type SchedHarness, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const APPROVED = ['Read(/home/alex/notes/**)', 'Bash(date)']
const ADDED = ['Edit(/home/alex/notes/**)', 'Bash(touch /home/alex/a)', 'Bash(touch /home/alex/b)']

/** The issue's first step: a restricted job proposed and approved ("Approve as it is"), through this checkout's Chronos. */
async function approvedJob(): Promise<SchedHarness> {
  const box = new ChronosBox(MON_0700_EDT, undefined, join(REPO, 'apps', 'chronos'))
  box.configure({ sessionRunner: 'talos', approvalRequired: true })
  box.create(draft({ runner: 'headless', permissions: 'restricted', allowed_tools: [...APPROVED] }))
  return startSched({ box })
}

const jobsFile = (x: SchedHarness) => join(x.box.home, '.config', 'chronos', 'jobs.json')
const recordFile = (x: SchedHarness) => join(x.box.stateDir(), 'approved', 'daily-digest.json')

/** The issue's second step: the scheduler's jobs.json edited by another process; the prompt is left as it is. */
function addToolsOutside(x: SchedHarness, extra: string[]) {
  const list = JSON.parse(readFileSync(jobsFile(x), 'utf8')) as Array<{ allowed_tools: string[] }>
  list[0]?.allowed_tools.push(...extra)
  writeFileSync(jobsFile(x), JSON.stringify(list, null, 2))
}

async function reviewCard(x: SchedHarness): Promise<CardT> {
  const snap = x.box.api<{ schedules: Array<{ content_hash: string; today?: string }> }>(['snapshot'])
  expect(snap.schedules[0]?.today).toBe('held')
  await x.app.patchSchedule(
    { op: 'adopt', id: 'daily-digest', content_hash: snap.schedules[0]?.content_hash },
    'general',
  )
  const cc = await x.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
  return cc.card
}

describe('the review card for a tools-only outside edit (#1765)', () => {
  test('Chronos records the approved tools; the card marks each added tool, calls out Bash and Edit, is high and warns', async () => {
    h = await approvedJob()
    addToolsOutside(h, ADDED)
    const card = await reviewCard(h)
    const body = card.body ?? ''
    expect(body).toContain('Prompt: unchanged')
    for (const tool of ADDED) expect(body).toContain(`+ ${tool}`)
    expect(body).not.toContain('+ Read(')
    expect(body).toContain(`Wider than approved. ${CAN_ACT_WORDS} New: ${ADDED.join(', ')}`)
    expect(card.risk).toBe('high')
    expect(card.warning).toBe(WIDENED_WARNING)
    expect(Card.safeParse(card).success).toBe(true)
  })

  test('the card says the change came from outside the app, and the wire provenance stays owner_form (#1757)', async () => {
    h = await approvedJob()
    addToolsOutside(h, ADDED)
    const card = await reviewCard(h)
    expect(card.destination?.find((d) => d.label === 'Proposed by')?.value).toBe('Changed outside the app')
    expect((card.payload as { proposed_by?: string }).proposed_by).toBe('owner_form')
  })

  test('a record from before Chronos kept tools: the card says the approved tools are unknown and warns about acting tools', async () => {
    h = await approvedJob()
    const rec = JSON.parse(readFileSync(recordFile(h), 'utf8')) as Record<string, unknown>
    delete rec.permissions
    delete rec.allowed_tools
    writeFileSync(recordFile(h), JSON.stringify(rec))
    addToolsOutside(h, ADDED) // edited after the upgrade: nothing on disk can stand in for what was approved
    const card = await reviewCard(h)
    const body = card.body ?? ''
    expect(body).toContain('Approved tools: unknown')
    for (const tool of ADDED) expect(body).toContain(tool)
    expect(body).not.toContain('Tools: unchanged')
    expect(card.risk).toBe('high')
    expect(card.warning).toBe(TOOLS_UNKNOWN_WARNING)
  })

  test('an old record of a job nobody has touched is filled in by Chronos, so the first outside edit shows a real diff', async () => {
    h = await approvedJob()
    const rec = JSON.parse(readFileSync(recordFile(h), 'utf8')) as Record<string, unknown>
    delete rec.permissions
    delete rec.allowed_tools
    writeFileSync(recordFile(h), JSON.stringify(rec))
    h.box.api(['snapshot']) // the upgrade's first look at the job
    addToolsOutside(h, ADDED)
    const card = await reviewCard(h)
    for (const tool of ADDED) expect(card.body).toContain(`+ ${tool}`)
    expect(card.warning).toBe(WIDENED_WARNING)
  })
})
