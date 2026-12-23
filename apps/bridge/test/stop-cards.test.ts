// A question or a stuck agent gets a card, like an error does (router/session-error-cards.ts): Clear session and Retry (a question has no
// Retry), answered only by the owner's signed tap, one card per stop, and the stop line with its Open terminal button stays beside it.
// Real hub and bridge, real transcript files in a throwaway Claude folder, workers.json as the supervisor writes it. No real claude.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CardT, MessageT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { claudeConfigDir } from '../src/claude-dir.ts'
import { isSessionErrorCard } from '../src/router/session-error-cards.ts'
import * as W from '../src/router/session-error-words.ts'
import { CUT_QUIET_MS, STUCK_MS } from '../src/router/stop-reason.ts'
import { STOP_CARD, STOP_LINE } from '../src/router/stop-reason-words.ts'
import { transcriptPath } from '../src/router/worker-context.ts'
import { eventually, type Harness, sleep, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))

const FIX = join(import.meta.dir, 'fixtures', 'transcripts')
const SESSION = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const MSG = 'm_owner_one'
const OWNER_TEXT = 'Please read the article and tell me what it says'

/** A sample with every record's time set to now (older stops are history to the watch). */
const fresh = (name: string): string[] =>
  readFileSync(join(FIX, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const r = JSON.parse(l) as Record<string, unknown>
      if ('timestamp' in r) r.timestamp = new Date().toISOString()
      return JSON.stringify(r)
    })
/** A typed prompt after the sample's normal end: the agent never answered it. */
const unanswered = (): string[] => [
  ...fresh('normal-end'),
  JSON.stringify({
    type: 'user',
    uuid: '00000000-0000-4000-8000-0000000000f1',
    isSidechain: false,
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'And the other file?' },
  }),
]

let h: Harness | undefined
const made: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function start() {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const claude = claudeConfigDir(h.bridge.ctx.env.userHome, h.bridge.ctx.env.claudeConfigDir)
  expect(realpathSync(claude).startsWith(realpathSync(tmpdir()))).toBe(true) // never a real Claude folder
  return { x: h, claude }
}

function writeWorkers(x: Harness, over: Record<string, unknown> = {}) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: SESSION,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/project',
          restarts: [],
          error: null,
          ...over,
        },
      },
    }),
  )
}

function putTranscript(claude: string, lines: string[], ageMs: number) {
  const path = transcriptPath(claude, '/home/alex/project', SESSION)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  const old = new Date(Date.now() - ageMs)
  utimesSync(path, old, old)
  made.push(join(claude, 'projects'))
  return path
}

function seedOwnerMessage(x: Harness, id = MSG, content = OWNER_TEXT) {
  x.bridge.router?.store.addRoute({
    message_id: id,
    thread_id: 'trip',
    notification: { content, meta: { message_id: id, thread_id: 'trip', trust: 'owner', kind: 'text' } },
    woke_at: Date.now() - 5_000,
    deadline_at: Date.now() + 600_000,
    cold: false,
  })
}

const cardsOf = (x: Harness): CardT[] =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'config')
    .map((f) => (f.frame as { card: CardT }).card)
    .filter((c) => isSessionErrorCard({ kind: c.kind, payload: c.payload }))
const update = (x: Harness, cardId: string) =>
  x.relay.frames.find(
    (f) =>
      f.direction === 'from_bridge' &&
      f.frame.type === 'card.update' &&
      f.frame.card_id === cardId &&
      (f.frame.state === 'done' || f.frame.state === 'failed'),
  )?.frame as { state: string; result?: { ok: boolean; text: string } } | undefined
const systemIn = (x: Harness): MessageT[] =>
  x.bridge.ctx.store.page({ thread_id: 'trip', limit: 50 }).messages.filter((m) => m.author === 'system')
const tick = (x: Harness) => x.bridge.optionCTick()
const retryRow = (x: Harness, c: CardT) =>
  x.bridge.router?.store.route(
    `${MSG}~retry~${(c.payload as { session_error: { record: string } }).session_error.record}`,
  )

/** A stop at the end of a transcript, the owner's message held, and the card made. */
async function withStop(opts: { name: string; age: number; lines?: string[]; message?: boolean; state?: string }) {
  const { x, claude } = await start()
  writeWorkers(x, { state: opts.state ?? 'live' })
  const path = putTranscript(claude, opts.lines ?? fresh(opts.name), opts.age)
  if (opts.message !== false) seedOwnerMessage(x)
  tick(x)
  await eventually(() => expect(cardsOf(x)).toHaveLength(1))
  return { x, claude, path, card: cardsOf(x)[0] as CardT }
}

/** A stop whose line is posted and for which no card is made. */
async function lineOnly(opts: { name: string; age: number; lines?: string[]; state?: string }) {
  const { x, claude } = await start()
  writeWorkers(x, { state: opts.state ?? 'live' })
  putTranscript(claude, opts.lines ?? fresh(opts.name), opts.age)
  seedOwnerMessage(x)
  tick(x)
  await eventually(() => expect(systemIn(x)).toHaveLength(1))
  tick(x)
  tick(x)
  await sleep(80) // timing-ok: negative window: a card made later would be here by now
  expect(cardsOf(x)).toHaveLength(0)
  return { x, lines: systemIn(x) }
}

/** The sample with new record ids, so it is a different stop in the same session. */
const renewed = (name: string): string[] => fresh(name).map((l) => l.replaceAll('-8000-00000000', '-8000-0000aaaa'))

describe('which stops get a card', () => {
  test('a question: the line with Open terminal only, no card (the owner answers in the thread)', async () => {
    const { lines } = await lineOnly({ name: 'trailing-question', age: 3 * 60_000 })
    expect(lines.map((m) => m.text)).toEqual([STOP_LINE.text('Trip')])
    expect(lines[0]?.actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
  })

  test('a stall while the pane is busy (its spinner keeps drawing): the line only, because Retry and Clear refuse a busy session', async () => {
    const { lines } = await lineOnly({ name: 'unanswered', age: STUCK_MS + 60_000, lines: unanswered(), state: 'busy' })
    expect(lines.map((m) => m.text)).toEqual([STOP_LINE.noReplyPrompt('Trip')])
    expect(lines[0]?.actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
  })

  test('a step with no result while the pane is busy: the line only', async () => {
    const step = fresh('tool-no-result').map((l) => l.replace('"name":"Bash"', '"name":"Read"'))
    const { lines } = await lineOnly({ name: 'tool-no-result', age: STUCK_MS + 60_000, lines: step, state: 'busy' })
    expect(lines.map((m) => m.text)).toEqual([STOP_LINE.tool('Trip', STUCK_MS)])
  })

  test('the same repeat on a session that is not busy: a card', async () => {
    const { card } = await withStop({ name: 'repeated-tool-call', age: 60_000, state: 'live' })
    expect(card.title).toBe(STOP_CARD.title('Trip', 'stuck'))
  })
})

describe('the card beside the line', () => {
  test('a stuck agent with the owner’s message held: the line keeps Open terminal; the card has Retry first, Clear session second, the message line and the warning', async () => {
    const { x, card } = await withStop({ name: 'repeated-tool-call', age: 60_000 })
    tick(x)
    tick(x)
    await sleep(80) // timing-ok: negative window: a second card or line would have been made by now
    expect(cardsOf(x)).toHaveLength(1)
    const lines = systemIn(x)
    expect(lines).toHaveLength(1)
    expect(lines[0]?.actions).toEqual([{ kind: 'open_terminal', thread: 'trip' }])
    expect(card.title).toBe(STOP_CARD.title('Trip', 'stuck'))
    expect(card.summary).toBe(STOP_CARD.summary.stuck)
    expect(card.body).toBe(STOP_CARD.body.stuck)
    expect(card.primary_label).toBe(W.BUTTONS.retry)
    expect(card.kill_label).toBe(W.BUTTONS.clear)
    expect(card.warning).toBe(W.RETRY_WARNING)
    expect(card.fields.map((f) => f.value)).toEqual([OWNER_TEXT])
  })

  test('a stuck agent with nothing to send again: Clear session and Dismiss, and a body that does not offer Retry', async () => {
    const { card } = await withStop({ name: 'repeated-tool-call', age: 60_000, message: false })
    expect(card.primary_label).toBe(W.BUTTONS.clear)
    expect(card.kill_label).toBe(W.DISMISS_BUTTON)
    expect(card.body).toBe(STOP_CARD.body.stuckNoMessage)
    expect(card.fields).toHaveLength(0)
  })

  test('a cut reply: its own words, Clear session and Dismiss, never Retry (it would redo the whole turn), even with a message held', async () => {
    const { x, card } = await withStop({ name: 'turn-cut', age: CUT_QUIET_MS + 1_000 })
    expect(card.title).toBe(STOP_CARD.title('Trip', 'cut'))
    expect(card.summary).toBe(STOP_CARD.summary.cut)
    expect(card.body).toBe(STOP_CARD.body.cut)
    expect(card.primary_label).toBe(W.BUTTONS.clear)
    expect(card.kill_label).toBe(W.DISMISS_BUTTON)
    expect(card.fields).toHaveLength(0)
    expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.cut('Trip')])
  })

  test('the card cannot be shown: the line is still posted, nothing throws', async () => {
    const { x, claude } = await start()
    writeWorkers(x)
    putTranscript(claude, fresh('turn-cut'), CUT_QUIET_MS + 1_000)
    const tr = x.bridge.ctx.transport as unknown as { sendDurable: (f: { type: string }) => Promise<unknown> }
    const orig = tr.sendDurable.bind(tr)
    tr.sendDurable = async (f) => {
      if (f.type === 'card.create') throw new Error('no relay')
      return orig(f)
    }
    tick(x)
    await eventually(() => expect(systemIn(x).map((m) => m.text)).toEqual([STOP_LINE.cut('Trip')]))
    expect(cardsOf(x)).toHaveLength(0)
  })
})

describe('the taps', () => {
  test('Clear session on a repeat and on a cut: a fresh conversation, and the card says so', async () => {
    for (const [name, age] of [
      ['repeated-tool-call', 60_000],
      ['turn-cut', CUT_QUIET_MS + 1_000],
    ] as const) {
      const { x, card } = await withStop({ name, age, message: false })
      await x.app.resolveCard(card, 'primary', card.payload_hash)
      await eventually(() => expect(update(x, card.id)).toBeDefined())
      expect(update(x, card.id)).toMatchObject({ state: 'done', result: { ok: true, text: W.RESULT.cleared } })
      await h?.stop()
      h = undefined
    }
  })

  test('Retry on a repeat: the owner’s message goes once more (the last record, not the run’s first call, is what must still stand)', async () => {
    const { x, card } = await withStop({ name: 'repeated-tool-call', age: 60_000 })
    await x.app.resolveCard(card, 'primary', card.payload_hash) // Retry is the first button when a message is held
    await eventually(() => expect(update(x, card.id)).toBeDefined())
    expect(update(x, card.id)).toMatchObject({ state: 'done', result: { ok: true, text: W.RESULT.retried } })
    expect(retryRow(x, card)?.notification.meta.redelivered).toBe('retry')
  })

  test('Retry twice: the second does nothing; a retried stop is never offered again by a later poll', async () => {
    const { x, card } = await withStop({ name: 'repeated-tool-call', age: 60_000 })
    const row = x.bridge.ctx.ledger.get(card.id)
    await x.bridge.ctx.sessionErrors?.onResolved(row as never, 'primary', 'card.resolve')
    await x.bridge.ctx.sessionErrors?.onResolved(row as never, 'primary', 'card.resolve')
    const failed = x.relay.frames.filter(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === card.id &&
        f.frame.state === 'failed',
    )
    expect(failed).toHaveLength(1)
    tick(x)
    tick(x)
    await sleep(80) // timing-ok: negative window: a second card would have been made by now
    expect(cardsOf(x)).toHaveLength(1)
    expect(systemIn(x)).toHaveLength(1)
  })

  test('a card whose session moved on (a newer record): a tap does nothing', async () => {
    const { x, path, card } = await withStop({ name: 'turn-cut', age: CUT_QUIET_MS + 1_000 })
    const next = JSON.stringify({
      type: 'assistant',
      uuid: '00000000-0000-4000-8000-0000000000f2',
      isSidechain: false,
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
    })
    writeFileSync(path, `${readFileSync(path, 'utf8')}${next}\n`)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await eventually(() => expect(update(x, card.id)).toBeDefined())
    expect(update(x, card.id)).toMatchObject({ state: 'failed', result: { text: W.RESULT.movedOn } })
  })

  test('a later stop of the same thread ends the earlier card', async () => {
    const { x, claude, card } = await withStop({ name: 'repeated-tool-call', age: 60_000 })
    putTranscript(claude, renewed('turn-cut'), CUT_QUIET_MS + 1_000)
    tick(x)
    await eventually(() => expect(cardsOf(x)).toHaveLength(2))
    expect(x.bridge.ctx.ledger.get(card.id)?.state).not.toBe('pending')
  })
})

describe('the wording is in one place', () => {
  test('no sentence of the stop card is written in the card or watch code', () => {
    for (const f of ['session-error-cards.ts', 'stop-watch.ts', 'stop-wiring.ts']) {
      const src = readFileSync(join(import.meta.dir, '..', 'src', 'router', f), 'utf8')
      expect(src, f).not.toMatch(/waiting for you|looks stuck|stopped partway/)
    }
  })
  test('the new lines: a hung reply, a notice with nobody to message, and one hour in the singular', () => {
    expect(STOP_LINE.noReplyStream('Trip')).toBe(
      'Trip looks stuck: it stopped partway through a reply and nothing has happened for over 30 minutes. Open its terminal to check on it.',
    )
    expect(STOP_LINE.noReplyNoticeExited('Trip')).toBe(
      "Trip's session ended before it carried on after a background task finished. Send a message to have it carry on.",
    )
    expect(STOP_LINE.tool('Trip', 3_600_000)).toContain('no result for over 1 hour.')
  })
  test('a stuck-step line says how long: 2 hours for a subagent, 30 minutes otherwise', () => {
    expect(STOP_LINE.tool('Trip', 2 * 3_600_000)).toContain('no result for over 2 hours.')
    expect(STOP_LINE.tool('Trip', 30 * 60_000)).toContain('no result for over 30 minutes.')
  })
})
