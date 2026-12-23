// The undo card (card.ts): "Undo to here" shows a card of kind 'undo', risk high (the passkey), that says what comes
// back, that ignored files (like .env) aren't restored, that a git point is the whole repo, and lists every new file
// that would be deleted. Only an approved card restores, once; a replay, an expired card or a card bound to another
// thread's message restores nothing. A relay without undo/1 gets no card.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindingFrom, type CardT, editedHash, payloadHash, UNDO_FEATURE, UndoCardPayload } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { UndoPoints } from '../src/undo/points.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'
import { type Harness, pushCardResolvePastRelay, sleep, startHarness, waitFor } from './helpers.ts'
import { undoOn } from './undo-on.ts'

undoOn()

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

/** A test's whole budget: the harness start (23 s of waits) and 30 s more, x3 as waitFor scales its waits, then t() for the time factor. */
const TEST_MS = t(23_000 + 30_000) * 3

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
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-card-')))
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, '.gitignore'), '.env\n')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}
const read = (p: string) => readFileSync(p, 'utf8')

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

/**
 * `taken`: the owner asked Main to take the message the thread's session could not (a dedicated thread with no session running parks an owner
 * message and offers it; nothing reaches Main until the owner taps). Without it the message stays parked and has no point of its own.
 */
async function setup(o: { features?: string[]; dedicated?: boolean; mainIsRepo?: boolean; taken?: boolean } = {}) {
  const r = repo()
  h = await startHarness({
    relay: { relayFeatures: o.features ?? ['schedules/1', UNDO_FEATURE] },
    bridge: { undo: { agentDir: o.mainIsRepo ? r : undefined } },
    ...(o.dedicated
      ? {
          config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
            ...c,
            threads: [...c.threads, thread('trip', 'Trip', { session: 'dedicated' })],
            dedicated: { enabled: true },
          })) as never,
        }
      : {}),
  })
  // birth times trusted whatever the file system the tests run on (restore.ts has the probe's own tests)
  const cards = h.bridge.ctx.undoCards
  if (cards) cards.seams = { probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() }
  const where = o.dedicated ? 'trip' : 'general'
  const sent = await h.app.sendMessage(where, 'tidy the readme please')
  if (!o.dedicated) await h.waitNotes(1)
  const id = sent.client_msg_id as string
  if (o.dedicated) await waitFor(() => h?.bridge.ctx.store.getMessage(id) !== undefined, 4000, 'the message row')
  const pts = new UndoPoints(h.bridge.ctx.store.db)
  if (o.dedicated) {
    await waitFor(() => h?.bridge.router?.store.offer(id) !== undefined, 8000, 'the message to be parked')
    if (o.taken) await h.bridge.router?.offers.take([id])
  }
  // the router's own point for this message first: this one, recorded after it, is the one the test works with (a parked message has none)
  if (!o.dedicated || o.taken) await waitFor(() => pts.get(id) !== undefined, 8000, "the router's point")
  const s = await snapshotFolder({ folder: r, thread: where, turn: id, undoDir: join(h.home, 'undo') })
  pts.record({ message_id: id, thread_id: where, turn: id, snapshot: s, at: 1 }, { replace: true })
  // the turn: an edit, a new file, an ignored file changed
  writeFileSync(join(r, 'a.txt'), 'edited\n')
  writeFileSync(join(r, 'made.txt'), 'made by the turn\n')
  writeFileSync(join(r, 'mine.txt'), 'the owner wants this one\n')
  writeFileSync(join(r, '.env'), 'KEY=after\n')
  return { hh: h, r, id }
}

const workers = (hh: Harness, state: string, cwd: string, heartbeatMs = Date.now()) =>
  writeFileSync(
    join(hh.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date(heartbeatMs).toISOString(), workers_supported: true },
      threads: {
        trip: {
          state,
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 0,
          cwd,
          error: null,
        },
      },
    }),
  )
/**
 * The mod reports main idle, as the real one does (an idle state has no turn id), after `turnsSince` turns started
 * since the test began (the link counts turn starts).
 */
const modIdle = (hh: Harness, turnsSince = 1) => {
  const mod = hh.bridge.ctx.mod
  const base = mod.turnStarts()
  mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: false }) as never
  mod.turnStarts = () => base + turnsSince
}
/** A scheduler that is there and ready, with this job's state today. */
const scheduleRunning = (hh: Harness, runner: 'headless' | 'session', today = 'running') => {
  const svc = hh.bridge.ctx.schedules
  if (!svc) throw new Error('no schedules')
  svc.disc = { state: 'ready' } as never
  svc.problem = null
  svc.lastGood = { schedules: [{ id: 'nightly', name: 'Nightly', runner, today }] } as never
  svc.safeSnapshot = async () => svc.lastGood as never // read only: what the test set
}

const undoCards = (hh: Harness) =>
  hh.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.raw.type === 'card.create' && (f.raw.card as CardT).kind === 'undo',
    )
    .map((f) => f.raw.card as CardT)

async function propose(hh: Harness, id: string): Promise<CardT> {
  const r = await hh.bridge.ctx.undoCards?.propose(id)
  if (!r?.ok) throw new Error(`no card: ${JSON.stringify(r)}`)
  await waitFor(() => undoCards(hh).length === 1, 4000, 'the undo card')
  return undoCards(hh)[0] as CardT
}
const finished = (hh: Harness, cardId: string) =>
  hh.relay.frames.find(
    (f) =>
      f.direction === 'from_bridge' &&
      f.raw.type === 'card.update' &&
      f.raw.card_id === cardId &&
      (f.raw.state === 'done' || f.raw.state === 'failed'),
  )?.raw

describe('the undo card', () => {
  // longer than every wait a test makes in turn, so one that fails says which, never just "timed out": the harness start
  // (up to 23 s before the waits' x3 scale; the first test below pins that to helpers.ts) and 30 s for the waits in setup and propose.
  // A flat 30 s was shorter than that chain, so a loaded CI machine could run a test out of time. Written as one scaled
  // number (not HARNESS_START_MS + ...) because scripts/timing-lint.ts cannot read an imported constant.
  // Not a fix for a slow stop(): that can still hang past any ceiling (Bridge.stop awaits are uncapped).
  setDefaultTimeout(TEST_MS)
  test('kind undo, risk high; says what comes back, that ignored files stay, that it is the whole repo, and what goes', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    expect(card.kind).toBe('undo')
    expect(card.risk).toBe('high')
    expect(card.thread_id).toBe('general')
    expect(card.warning).toContain("ignored files (like .env) aren't restored")
    expect(card.body).toContain('a.txt')
    expect(card.body).toContain('whole repository')
    expect(card.body).toContain(r)
    const del = card.fields.find((f) => f.key === 'delete')
    expect(del?.editable).toBe(true)
    expect(del?.value.split('\n').sort()).toEqual(['made.txt', 'mine.txt'])
    expect(UndoCardPayload.parse(card.payload)).toMatchObject({ message_id: id, kind: 'git', root: r })
  })

  test('approved: the files come back, only the listed new files go, and the card is done', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    const edits = { fields: [{ key: 'delete', value: 'made.txt' }] }
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary', {
      edited: edits,
      edited_hash: editedHash(bindingFrom(card), edits),
    })
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the card to finish')
    expect(finished(hh, card.id)?.state).toBe('done')
    expect(read(join(r, 'a.txt'))).toBe('a\n')
    expect(existsSync(join(r, 'made.txt'))).toBe(false)
    expect(read(join(r, 'mine.txt'))).toBe('the owner wants this one\n')
    expect(read(join(r, '.env'))).toBe('KEY=after\n')
    await waitFor(() => hh.notes.some((n) => n.content.includes('Files were undone back to')), 4000, 'the line')
  })

  test('a replayed approval restores nothing a second time', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    const frame = await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the card to finish')
    writeFileSync(join(r, 'a.txt'), 'edited again after the undo\n')
    hh.relay.sendToBridge(frame)
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await hh.bridge.inbound?.idle()
    expect(read(join(r, 'a.txt'))).toBe('edited again after the undo\n')
  })

  test('kill: nothing is restored', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'kill')
    await waitFor(() => hh.bridge.ctx.ledger.get(card.id)?.state !== 'pending', 4000, 'the card to close')
    await hh.bridge.inbound?.idle()
    expect(read(join(r, 'a.txt'))).toBe('edited\n')
  })

  test('an expired card restores nothing', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    const past = new Date(Date.now() - 60_000).toISOString()
    const old: CardT = { ...card, id: 'c_01JBF3V7Q8K2M4N6P8R0S9T9T8', created_at: past, expires_at: past }
    old.payload_hash = payloadHash(bindingFrom(old))
    hh.bridge.ctx.ledger.create(old, 'bridge')
    await pushCardResolvePastRelay(hh, old, old.payload_hash, 'primary')
    await waitFor(() => hh.bridge.ctx.ledger.get(old.id)?.state === 'expired', 4000, 'the card to expire')
    await hh.bridge.inbound?.idle()
    expect(read(join(r, 'a.txt'))).toBe('edited\n')
  })

  test("a card in one thread bound to another thread's message restores nothing", async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    const forged: CardT = { ...card, id: 'c_01JBF3V7Q8K2M4N6P8R0S9T9T7', thread_id: 'inbox' }
    forged.payload_hash = payloadHash(bindingFrom(forged))
    hh.bridge.ctx.ledger.create(forged, 'bridge')
    await pushCardResolvePastRelay(hh, forged, forged.payload_hash, 'primary')
    await waitFor(() => finished(hh, forged.id) !== undefined, 6000, 'the card to finish')
    expect(finished(hh, forged.id)?.state).toBe('failed')
    expect(read(join(r, 'a.txt'))).toBe('edited\n')
  })

  test('an edited box can only delete new files, by their exact name', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    writeFileSync(join(tmpdir(), 'talos-undo-outside.txt'), 'outside\n')
    const value = ['a.txt', '.env', '../talos-undo-outside.txt', join(r, 'made.txt'), ' mine.txt', 'made.txt '].join(
      '\n',
    )
    const edits = { fields: [{ key: 'delete', value }] }
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary', {
      edited: edits,
      edited_hash: editedHash(bindingFrom(card), edits),
    })
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the card to finish')
    expect(read(join(r, 'a.txt'))).toBe('a\n') // restored, never deleted
    expect(read(join(r, '.env'))).toBe('KEY=after\n')
    expect(existsSync(join(tmpdir(), 'talos-undo-outside.txt'))).toBe(true)
    expect(existsSync(join(r, 'made.txt'))).toBe(true)
    expect(existsSync(join(r, 'mine.txt'))).toBe(true)
  })

  test('a point taken again for the message after the card was shown: refused', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    const s = await snapshotFolder({ folder: r, thread: 'general', turn: id, undoDir: join(hh.home, 'undo') })
    new UndoPoints(hh.bridge.ctx.store.db).record(
      { message_id: id, thread_id: 'general', turn: id, snapshot: s, at: 2 },
      { replace: true },
    )
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the card to finish')
    expect(finished(hh, card.id)?.state).toBe('failed')
    expect(read(join(r, 'a.txt'))).toBe('edited\n')
  })

  test('a point taken again while the restore waited its turn: refused, nothing restored', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    const undo = hh.bridge.ctx.undo
    if (!undo) throw new Error('no undo seam')
    const real = undo.exclusive.bind(undo)
    // a record queued on the chain ahead of the restore: it runs first
    undo.exclusive = async (threads, fn) => {
      const s = await snapshotFolder({ folder: r, thread: 'general', turn: id, undoDir: join(hh.home, 'undo') })
      new UndoPoints(hh.bridge.ctx.store.db).record(
        { message_id: id, thread_id: 'general', turn: id, snapshot: s, at: 3 },
        { replace: true },
      )
      return real(threads, fn)
    }
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the card to finish')
    expect(finished(hh, card.id)?.state).toBe('failed')
    expect(read(join(r, 'a.txt'))).toBe('edited\n')
  })

  test('a session that became busy after the card was shown: refused at restore, nothing restored', async () => {
    const { hh, r, id } = await setup()
    const card = await propose(hh, id)
    hh.bridge.ctx.mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: true }) as never
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the card to finish')
    expect(finished(hh, card.id)).toMatchObject({ state: 'failed' })
    expect(finished(hh, card.id)?.result).toMatchObject({ text: expect.stringContaining('Stop the session first') })
    expect(read(join(r, 'a.txt'))).toBe('edited\n')
  })

  test("a dedicated thread whose folder is main's: the card says Main shares it; an isolated folder says nothing", async () => {
    const shared = await setup({ dedicated: true, mainIsRepo: true })
    modIdle(shared.hh)
    workers(shared.hh, 'idle', shared.r)
    const card = await propose(shared.hh, shared.id)
    expect(card.body).toContain('This folder is shared with Main')
    await shared.hh.stop()
    h = undefined
    const alone = await setup()
    expect((await propose(alone.hh, alone.id)).body).not.toContain('shared with')
  })

  // the lanes: the card's answer holds MAIN_LANE (main can write in that folder), so main's next message waits behind
  // it; the guard on hand-overs (RestoringRoots) is covered by the scheduled-run test below
  test(
    "an undo of main's folder holds main's next messages on their lane, whichever thread the card is in",
    async () => {
      const { hh, r, id } = await setup({ dedicated: true, mainIsRepo: true, taken: true })
      workers(hh, 'failed', join(r, 'elsewhere'))
      modIdle(hh)
      scheduleRunning(hh, 'headless', 'not_due')
      const card = await propose(hh, id)
      const undo = hh.bridge.ctx.undo
      if (!undo) throw new Error('no undo seam')
      let open = () => {}
      const gate = new Promise<void>((res) => {
        open = res
      })
      const real = undo.exclusive.bind(undo)
      let entered = false
      undo.exclusive = async (threads, fn) =>
        real(threads, async () => {
          entered = true
          await gate
          return fn()
        })
      const before = hh.notes.length
      await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
      await waitFor(() => entered, 4000, 'the restore to start')
      await hh.app.sendMessage('general', 'sent while the undo runs')
      await sleep(t(400)) // timing-ok: negative window, from the held lane: nothing may reach the agent while the undo runs
      expect(hh.notes.slice(before).some((n) => n.content.includes('sent while the undo runs'))).toBe(false)
      open()
      await waitFor(() => hh.notes.some((n) => n.content.includes('sent while the undo runs')), 6000, 'the message')
    },
    TEST_MS,
  )

  test('refuses an approved restore when SDK Main starts a turn', async () => {
    const { MAIN_LIVE_FILE, sdkMainState } = await import('../src/main-wake.ts')
    const { hh, r, id } = await setup({ mainIsRepo: true })
    modIdle(hh)
    const ctx = hh.bridge.ctx
    ctx.env.mainSdk = true
    const liveFile = join(hh.home, MAIN_LIVE_FILE)
    writeFileSync(liveFile, JSON.stringify({ session: 's', at: ctx.clock.now(), busy: false }))
    const card = await propose(hh, id)
    const now = ctx.clock.now()
    writeFileSync(liveFile, JSON.stringify({ session: 's', at: now, busy: true }))
    expect(sdkMainState(hh.home, now)?.state.busy).toBe(true)
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await waitFor(() => finished(hh, card.id) !== undefined, 6000, 'the undo decision')
    expect({ state: finished(hh, card.id)?.state, file: read(join(r, 'a.txt')) }).toEqual({
      state: 'failed',
      file: 'edited\n',
    })
  })
})
