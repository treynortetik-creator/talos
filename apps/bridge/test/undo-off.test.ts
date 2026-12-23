// Undo switched off (UNDO in packages/protocol/src/undo.ts, as shipped). No route changes a byte of the thread's folder: not a
// request, with or without "Always allow undos", not a card that was open when it was switched off, not a direct call. No point
// is taken, and nothing saved before is removed. Once it is on again, only points taken after that moment count.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CardT, UNDO, UNDO_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { UndoPoints } from '../src/undo/points.ts'
import { UndoService } from '../src/undo/service.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'
import { noteUndoSwitch } from '../src/undo/switch.ts'
import { undoTo } from '../src/undo/undo-to.ts'
import { type Harness, pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))

const SHIPPED = UNDO.on
const OFF = 'Undo is switched off for now. Nothing was changed.'
let h: Harness | undefined
afterEach(async () => {
  UNDO.on = SHIPPED
  await h?.stop()
  h = undefined
})

const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=Alex Example', '-c', 'user.email=alex@example.com', ...args], { cwd })
function folder(kind: 'git' | 'copy'): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-off-')))
  writeFileSync(join(r, 'a.txt'), 'saved\n')
  writeFileSync(join(r, 'gone.txt'), 'saved\n')
  if (kind === 'git') {
    git(r, 'init', '-q', '-b', 'main')
    git(r, 'add', '-A')
    git(r, 'commit', '-q', '-m', 'one')
  }
  return r
}
/** Every name under `d`, .git included, with its bytes, mode, inode and change time: any write at all shows. */
const bytes = (d: string, at = ''): string[] =>
  readdirSync(join(d, at))
    .sort()
    .flatMap((n) => {
      const p = join(at, n)
      const st = lstatSync(join(d, p))
      if (st.isDirectory()) return [`${p}/ ${st.mode} ${st.ino} ${st.mtimeMs}`, ...bytes(d, p)]
      return [`${p} ${st.mode} ${st.ino} ${st.mtimeMs} ${readFileSync(join(d, p), 'base64')}`]
    })

/** A bridge with a point taken while undo was on and the turn's edits made since; `card`: its undo card is open. Then off. */
async function setup(o: { kind: 'git' | 'copy'; grant?: boolean; card?: boolean }) {
  UNDO.on = true
  const r = folder(o.kind)
  const hh = await startHarness({
    relay: { relayFeatures: ['schedules/1', UNDO_FEATURE] },
    bridge: { undo: { agentDir: r } },
    ...(o.grant
      ? { config: ((c: object) => ({ ...c, always_allow: [{ kind: 'undo', destination: null }] })) as never }
      : {}),
  })
  h = hh
  const { ctx } = hh.bridge
  if (ctx.undoCards)
    ctx.undoCards.seams = { probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() }
  const sent = await hh.app.sendMessage('general', 'tidy the readme please')
  await hh.waitNotes(1)
  const id = sent.client_msg_id as string
  const points = new UndoPoints(ctx.store.db)
  await waitFor(() => points.get(id) !== undefined, 8000, "the router's point")
  const undoDir = join(hh.home, 'undo')
  const snapshot = await snapshotFolder({ folder: r, thread: 'general', turn: id, undoDir })
  points.record({ message_id: id, thread_id: 'general', turn: id, snapshot, at: Date.now() }, { replace: true })
  expect(points.get(id)).toMatchObject({ state: 'ready', kind: o.kind })
  writeFileSync(join(r, 'a.txt'), 'edited\n')
  spawnSync('rm', [join(r, 'gone.txt')])
  // the session is known to be idle, so a grant would pass the undo with no card
  const base = ctx.mod.turnStarts()
  ctx.mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: false }) as never
  ctx.mod.turnStarts = () => base + 1
  const cards = () => frames(hh, 'card.create').map((f) => f.card as CardT)
  if (o.card) {
    expect(await ctx.undoCards?.propose(id)).toMatchObject({ ok: true })
    await waitFor(() => cards().length === 1, 4000, 'the card')
  }
  UNDO.on = false
  noteUndoSwitch(ctx.store, Date.now())
  const kept = () => ({
    folder: bytes(r),
    store: existsSync(undoDir) ? bytes(undoDir).filter((l) => !l.startsWith('.lock')) : [],
    rows: ctx.store.db.query('SELECT * FROM undo_points ORDER BY message_id').all(),
  })
  return { hh, ctx, r, id, points, cards, kept, before: kept() }
}
const frames = (hh: Harness, type: string) =>
  hh.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === type).map((f) => f.raw)

test('it ships switched off', () => {
  expect(SHIPPED).toBe(false)
})

describe.each(['git', 'copy'] as const)('switched off, a %s point from before: no byte changes', (kind) => {
  test.each([false, true])('a request from an app that still offers it (always allowed: %s)', async (grant) => {
    const { hh, id, before, kept, cards } = await setup({ kind, grant })
    const f = await hh.app.sendUndoRequest('general', id)
    const res = await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      direction: 'from_bridge',
    })
    expect(res).toMatchObject({ ok: false, text: OFF })
    expect(res.card_id).toBeUndefined()
    await hh.bridge.inbound?.idle()
    expect(cards()).toHaveLength(0)
    expect(kept()).toEqual(before)
  })

  test('a card that was open is approved: it closes with the sentence', async () => {
    const { hh, before, kept, cards } = await setup({ kind, card: true })
    const card = cards()[0] as CardT
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    const end = () => frames(hh, 'card.update').find((f) => f.card_id === card.id && f.result)
    await waitFor(() => end() !== undefined, 6000, 'the card to close')
    expect(end()).toMatchObject({ state: 'failed', result: { ok: false, text: OFF } })
    expect(hh.bridge.ctx.ledger.get(card.id)?.state).not.toBe('pending')
    await hh.bridge.inbound?.idle()
    expect(kept()).toEqual(before)
  })

  test('the calls below the request are refused too', async () => {
    const { ctx, id, before, kept, cards } = await setup({ kind, grant: true })
    expect(await ctx.undoCards?.propose(id)).toEqual({ ok: false, why: OFF })
    expect(await undoTo(ctx, { messageId: id, deletes: [] })).toMatchObject({ ok: false })
    expect(cards()).toHaveLength(0)
    expect(kept()).toEqual(before)
  })

  test('a new message is delivered with no point, and no old one is touched', async () => {
    const { hh, points, before, kept } = await setup({ kind })
    const sent = await hh.app.sendMessage('general', 'and the changelog')
    await hh.waitNotes(2)
    await hh.bridge.inbound?.idle()
    const id = sent.client_msg_id as string
    expect(points.get(id)).toBeUndefined()
    const receipts = frames(hh, 'receipt').filter((f) => f.message_id === id)
    expect(receipts.length).toBeGreaterThan(0)
    for (const f of receipts) expect(f.undo).toBeUndefined()
    expect(kept()).toEqual(before)
  })
})

test('an undo that was cut off by a restart is still closed at start', async () => {
  const { hh, ctx, cards } = await setup({ kind: 'copy', card: true })
  const card = cards()[0] as CardT
  const ts = new Date().toISOString()
  const said = { card_id: card.id, action: 'primary' as const, payload_hash: card.payload_hash, ts }
  expect(ctx.ledger.resolve(said, Date.now()).ok).toBe(true)
  await ctx.undoCards?.recover()
  await waitFor(() => frames(hh, 'card.update').some((f) => f.card_id === card.id && f.result), 4000, 'the card to end')
  expect(frames(hh, 'card.update').find((f) => f.card_id === card.id && f.result)).toMatchObject({
    result: { ok: false, text: expect.stringContaining('restarted during the undo') },
  })
})

test('at start the store is not swept: an unfinished copy stays while it is off, and goes once it is on', async () => {
  const undoDir = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-off-store-')))
  const left = join(undoDir, 'general.r-01234567', 'm_1')
  mkdirSync(left, { recursive: true })
  const start = () =>
    new UndoService({
      points: new UndoPoints(new Database(':memory:')),
      undoDir,
      clock: { now: () => Date.now() } as never,
      log: nullLogger,
    }).ready()
  await start()
  expect(existsSync(left)).toBe(true)
  UNDO.on = true
  await start()
  expect(existsSync(left)).toBe(false)
})

describe('switched on again', () => {
  test('a point from before is not offered and its open card restores nothing; a new one works', async () => {
    const { hh, ctx, r, id, points, cards, before, kept } = await setup({ kind: 'copy', card: true })
    expect(ctx.undoMarks?.of(id)).toBeUndefined()
    const card = cards()[0] as CardT
    UNDO.on = true
    await Bun.sleep(5)
    noteUndoSwitch(ctx.store, Date.now())
    ctx.undoMarks?.setRelayFeatures([UNDO_FEATURE])
    expect(ctx.undoMarks?.of(id)).toEqual({ state: 'not_saved' }) // an app that kept 'ready' is told
    expect(await ctx.undoCards?.propose(id)).toMatchObject({ ok: false, why: expect.stringContaining('from before') })
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await waitFor(() => frames(hh, 'card.update').some((f) => f.card_id === card.id && f.result), 6000, 'the card')
    expect(kept()).toEqual(before)

    await Bun.sleep(5)
    noteUndoSwitch(ctx.store, Date.now() + 60_000) // a later start while on moves nothing
    const undoDir = join(hh.home, 'undo')
    const snapshot = await snapshotFolder({ folder: r, thread: 'general', turn: id, undoDir, fresh: true })
    points.record({ message_id: id, thread_id: 'general', turn: id, snapshot, at: Date.now() }, { replace: true })
    writeFileSync(join(r, 'a.txt'), 'edited again\n')
    expect(ctx.undoMarks?.of(id)).toEqual({ state: 'ready' })
    expect(await undoTo(ctx, { messageId: id, deletes: [] })).toMatchObject({ ok: true })
    expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('edited\n')
  })
})
