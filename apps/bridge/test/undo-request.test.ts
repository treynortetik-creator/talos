// "Undo to here" from the phone at the bridge: a signed undo.request gets the undo card for that owner message, or why
// not, once per control_id. A message's undo point rides on its `delivered` receipt and its history rows, only to a relay
// that says undo/1 (an older relay never sees the field); a point recorded after the receipt is sent on a second one.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CardT, newUlid, UNDO_FEATURE } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { HISTORY_RESET_KEY } from '../src/history-recover.ts'
import { UndoPoints } from '../src/undo/points.ts'
import { NO_POINT_TEXT } from '../src/undo/request.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { type Snapshot, type SnapshotOpts, snapshotFolder } from '../src/undo/snapshot.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'
import { undoOn } from './undo-on.ts'

undoOn()

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

setDefaultTimeout(30_000)

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alex Example',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex Example',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
}
const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
function repo(): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-request-')))
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, '.gitignore'), '.env\n')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}

/** Main's folder is a repo, so the router takes a point before each hand-over; the relay says undo/1 unless told. */
type Later = (s: Snapshot) => Promise<Snapshot>
const trip = {
  id: 'trip',
  name: 'Trip',
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session: 'dedicated',
}
async function up(o: { undo?: boolean; snapshot?: Later; dedicated?: boolean } = {}) {
  const r = repo()
  h = await startHarness({
    ...(o.dedicated
      ? {
          config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
            ...c,
            threads: [...c.threads, trip],
            dedicated: { enabled: true },
          })) as never,
        }
      : {}),
    relay: { relayFeatures: ['schedules/1', ...(o.undo === false ? [] : [UNDO_FEATURE])] },
    bridge: {
      undo: {
        agentDir: r,
        ...(o.snapshot ? { snapshot: async (x: SnapshotOpts) => (o.snapshot as Later)(await snapshotFolder(x)) } : {}),
      },
    },
  })
  const cards = h.bridge.ctx.undoCards
  if (cards) cards.seams = { probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() }
  return { hh: h, r }
}

/** An owner message, handed over (its point taken first), and its `delivered` receipt. */
async function sent(hh: Harness, text = 'tidy the readme please') {
  const s = await hh.app.sendMessage('general', text)
  const id = s.client_msg_id as string
  await waitFor(() => new UndoPoints(hh.bridge.ctx.store.db).get(id) !== undefined, 8000, 'the point')
  const receipt = await hh.relay.expectFrame('receipt', (f) => f.message_id === id && f.state === 'delivered', {
    direction: 'from_bridge',
  })
  idle(hh)
  return { id, receipt }
}

/** Main's session is idle again, its turn over (the mod reports it idle, a turn started since): undo may be offered. */
function idle(hh: Harness) {
  const mod = hh.bridge.ctx.mod
  const base = mod.turnStarts()
  mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: false }) as never
  mod.turnStarts = () => base + 1
}

const results = (hh: Harness, controlId: string) =>
  hh.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'undo.request.result')
    .map((f) => f.frame as { control_id: string; ok: boolean; text: string; card_id?: string; code?: string })
    .filter((f) => f.control_id === controlId)
const result = (hh: Harness, controlId: string) =>
  hh.relay.expectFrame('undo.request.result', (f) => f.control_id === controlId, {
    answerTo: controlId,
    direction: 'from_bridge',
  })
const undoCards = (hh: Harness) =>
  hh.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create')
    .map((f) => (f.frame as unknown as { card: CardT }).card)
    .filter((c) => c.kind === 'undo')

describe('undo.request at the bridge', () => {
  test('a message whose turn changed the folder: the undo card, and its id in the result', async () => {
    const { hh, r } = await up()
    const { id } = await sent(hh)
    writeFileSync(join(r, 'a.txt'), 'edited by the turn\n')
    const f = await hh.app.sendUndoRequest('general', id)
    const res = await result(hh, f.control_id)
    expect(res.ok).toBe(true)
    const cards = undoCards(hh)
    expect(cards).toHaveLength(1)
    expect(res.card_id).toBe(cards[0]?.id)
  })

  test("another thread's id, or a message with no point: refused, no card", async () => {
    const { hh, r } = await up()
    const { id } = await sent(hh)
    writeFileSync(join(r, 'a.txt'), 'edited by the turn\n')
    const wrong = await hh.app.sendUndoRequest('trip', id)
    expect(await result(hh, wrong.control_id)).toMatchObject({ ok: false, text: NO_POINT_TEXT })
    const none = await hh.app.sendUndoRequest('general', `m_${newUlid()}`)
    expect(await result(hh, none.control_id)).toMatchObject({ ok: false, text: NO_POINT_TEXT })
    expect(undoCards(hh)).toHaveLength(0)
  })

  test('the same control_id again: the stored result goes out again, and no second card', async () => {
    const { hh, r } = await up()
    const { id } = await sent(hh)
    writeFileSync(join(r, 'a.txt'), 'edited by the turn\n')
    const first = await hh.app.sendUndoRequest('general', id)
    const res = await result(hh, first.control_id)
    const again = await hh.app.sendUndoRequest('general', id, { control_id: first.control_id })
    await waitFor(() => results(hh, first.control_id).length >= 2, 4000, 'the stored result again')
    expect(again.id).not.toBe(first.id)
    const ids = results(hh, first.control_id).map((x) => (x as unknown as { id: string }).id)
    expect(new Set(ids).size).toBe(ids.length) // each delivery has its own envelope id
    expect(new Set(results(hh, first.control_id).map((x) => x.card_id))).toEqual(new Set([res.card_id]))
    expect(undoCards(hh)).toHaveLength(1)
  })

  test('signed before the history was reset: refused as stale, no card', async () => {
    const { hh, r } = await up()
    const { id } = await sent(hh)
    writeFileSync(join(r, 'a.txt'), 'edited by the turn\n')
    hh.bridge.ctx.store.kvSet(HISTORY_RESET_KEY, new Date(Date.now() + 60_000).toISOString())
    const f = await hh.app.sendUndoRequest('general', id)
    expect(await result(hh, f.control_id)).toMatchObject({ ok: false, code: 'control_stale' })
    expect(undoCards(hh)).toHaveLength(0)
  })

  test('unsigned, altered after signing, or with an unknown key: refused, no result, no card', async () => {
    const { hh, r } = await up()
    const { id } = await sent(hh)
    writeFileSync(join(r, 'a.txt'), 'edited by the turn\n')
    const control_id = newUlid()
    const signed = await hh.app.sign({ ...mkFrame('undo.request'), control_id, thread_id: 'general', message_id: id })
    hh.relay.sendToBridge({ ...signed, message_id: `m_${newUlid()}` }) // changed after signing
    const { osig: _dropped, ...unsigned } = signed
    hh.relay.sendToBridge({ ...unsigned, id: newUlid() }) // never signed
    const extra = await hh.app.sign({ ...mkFrame('undo.request'), control_id, thread_id: 'general', message_id: id })
    hh.relay.sendToBridge({ ...extra, also_delete: ['a.txt'] }) // a key the frame does not have
    await sleep(500)
    expect(results(hh, control_id)).toHaveLength(0)
    expect(undoCards(hh)).toHaveLength(0)
    idle(hh) // the refusals were told to the session: its turn on them is over too
    const good = await hh.app.sendUndoRequest('general', id) // and a sound one still goes through
    expect(await result(hh, good.control_id)).toMatchObject({ ok: true })
  })

  test('one signed more than 10 minutes ago (a relay that held it): refused, no card', async () => {
    const { hh, r } = await up()
    const { id } = await sent(hh)
    writeFileSync(join(r, 'a.txt'), 'edited by the turn\n')
    const control_id = newUlid()
    const ts = new Date(Date.now() - 11 * 60_000).toISOString()
    const old = await hh.app.sign({ ...mkFrame('undo.request'), ts, control_id, thread_id: 'general', message_id: id })
    hh.relay.sendToBridge(old)
    await sleep(500)
    expect(results(hh, control_id)).toHaveLength(0)
    expect(undoCards(hh)).toHaveLength(0)
  })
})
