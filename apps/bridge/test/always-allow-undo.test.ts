// "Always allow undos", end to end through undo.request (owner 2026-11-21): under the grant an undo that deletes nothing, on a
// session known to be idle, is applied without a card; one that would delete files, or one on a session Talos can't read, still
// gets its card. A passed undo sends the app no card at all: no card.create, no card.update, no card id in the result.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CardT, newUlid, UNDO_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { UndoPoints } from '../src/undo/points.ts'
import { onUndoRequest } from '../src/undo/request.ts'
import { UNDO_DELETES } from '../src/undo/restore.ts'
import { snapshotFolder } from '../src/undo/snapshot.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'
import { undoOn } from './undo-on.ts'

undoOn()

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

setDefaultTimeout(t(60_000))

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
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-grant-')))
  git(r, 'init', '-q', '-b', 'main')
  writeFileSync(join(r, 'a.txt'), 'a\n')
  git(r, 'add', '-A')
  git(r, 'commit', '-q', '-m', 'one')
  return r
}

function plainFolder(): string {
  const r = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-grant-copy-')))
  writeFileSync(join(r, 'a.txt'), 'a\n')
  return r
}

async function setup(
  o: { newFile?: boolean; idle?: boolean; grant?: boolean; unreadable?: 'with-edit' | 'alone' } = {},
) {
  // a folder outside git gets a copy point: only a copy plan lists the folders it cannot read
  const r = o.unreadable ? plainFolder() : repo()
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', UNDO_FEATURE] },
    bridge: { undo: { agentDir: undefined } },
    ...(o.grant === false
      ? {}
      : {
          config: ((c: object) => ({ ...c, always_allow: [{ kind: 'undo', destination: null }] })) as never,
        }),
  })
  const cards = h.bridge.ctx.undoCards
  if (cards) cards.seams = { probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() }
  const sent = await h.app.sendMessage('general', 'tidy the readme please')
  await h.waitNotes(1)
  const id = sent.client_msg_id as string
  const pts = new UndoPoints(h.bridge.ctx.store.db)
  await waitFor(() => pts.get(id) !== undefined, 8000, "the router's point")
  const s = await snapshotFolder({ folder: r, thread: 'general', turn: id, undoDir: join(h.home, 'undo') })
  pts.record({ message_id: id, thread_id: 'general', turn: id, snapshot: s, at: 1 }, { replace: true })
  if (o.unreadable !== 'alone') writeFileSync(join(r, 'a.txt'), 'edited\n')
  if (o.unreadable) {
    mkdirSync(join(r, 'cache'))
    writeFileSync(join(r, 'cache', 'blob'), 'x')
    chmodSync(join(r, 'cache'), 0o000)
  }
  if (o.newFile) writeFileSync(join(r, 'made.txt'), 'made by the turn\n')
  if (o.idle !== false) {
    // the mod reports main idle, a turn started since
    const mod = h.bridge.ctx.mod
    const base = mod.turnStarts()
    mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: false }) as never
    mod.turnStarts = () => base + 1
  }
  return { hh: h, r, id }
}

const fromBridge = (hh: Harness, type: string) =>
  hh.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === type).map((f) => f.raw)
const undoCards = (hh: Harness) =>
  fromBridge(hh, 'card.create')
    .map((f) => f.card as CardT)
    .filter((c) => c.kind === 'undo')

describe('an undo under an undo grant', () => {
  test('one that deletes nothing, on an idle session: restored with no card, and the app is sent nothing about a card', async () => {
    const { hh, r, id } = await setup()
    const f = await hh.app.sendUndoRequest('general', id)
    const res = await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    expect(res.card_id).toBeUndefined()
    await waitFor(() => readFileSync(join(r, 'a.txt'), 'utf8') === 'a\n', 8000, 'the file back')
    // the result is a line in the thread; the app never hears of a card it did not get
    await waitFor(
      () =>
        hh.bridge.ctx.store
          .page({ thread_id: 'general', limit: 50 })
          .messages.some((m) => m.author === 'system' && m.text?.startsWith('Undo done')),
      8000,
      'the result line',
    )
    expect(undoCards(hh)).toHaveLength(0)
    expect(fromBridge(hh, 'card.update')).toHaveLength(0)
  })

  test('one that would delete a new file still gets its card', async () => {
    const { hh, r, id } = await setup({ newFile: true })
    const f = await hh.app.sendUndoRequest('general', id)
    const res = await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    const cards = undoCards(hh)
    expect(cards).toHaveLength(1)
    expect(res.card_id).toBe(cards[0]?.id)
    expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('edited\n') // nothing restored until he taps
  })

  test("one on a session Talos can't read (state unknown) still gets its card", async () => {
    const { hh, r, id } = await setup({ idle: false })
    const f = await hh.app.sendUndoRequest('general', id)
    const res = await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    expect(res.ok).toBe(true)
    expect(undoCards(hh)).toHaveLength(1)
    expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('edited\n')
  })

  test('without the grant the same safe undo is a card', async () => {
    const { hh, id } = await setup({ grant: false })
    const f = await hh.app.sendUndoRequest('general', id)
    await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    expect(undoCards(hh)).toHaveLength(1)
  })
})

describe('an undo under a grant, with a folder Talos cannot read', () => {
  // skip: root reads any folder, so a folder the owner cannot read does not exist for it
  const ordinary = process.getuid?.() !== 0
  const unlock = (r: string) => chmodSync(join(r, 'cache'), 0o700)

  // skip: root reads any folder, so a folder the owner cannot read does not exist for it
  test.skipIf(!ordinary)(
    'a readable edit and an unreadable new folder: not passed silently, the card names the folder',
    async () => {
      const { hh, r, id } = await setup({ unreadable: 'with-edit' })
      try {
        const f = await hh.app.sendUndoRequest('general', id)
        await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
          direction: 'from_bridge',
        })
        const cards = undoCards(hh)
        expect(cards).toHaveLength(1)
        expect(cards[0]?.body).toContain("a folder Talos can't read is in the way")
        expect(cards[0]?.body).toContain('cache')
        expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('edited\n') // nothing restored until he taps
      } finally {
        unlock(r)
      }
    },
  )

  // skip: root reads any folder, so a folder the owner cannot read does not exist for it
  test.skipIf(!ordinary)('an unreadable new folder as the only change: a card, never "nothing to undo"', async () => {
    const { hh, r, id } = await setup({ unreadable: 'alone' })
    try {
      const f = await hh.app.sendUndoRequest('general', id)
      const res = await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
        direction: 'from_bridge',
      })
      expect(JSON.stringify(res)).not.toContain('Nothing to undo')
      expect(undoCards(hh)).toHaveLength(1)
      expect(undoCards(hh)[0]?.fields).toEqual([]) // never offered for deletion
    } finally {
      unlock(r)
    }
  })
})

describe('a passed undo and a restart or a slow restore', () => {
  const systemLines = (hh: Harness) =>
    hh.bridge.ctx.store
      .page({ thread_id: 'general', limit: 50 })
      .messages.filter((m) => m.author === 'system')
      .map((m) => m.text ?? '')

  test('the app is told BEFORE the restore runs (a long restore would outlast its wait)', async () => {
    const { hh, r, id } = await setup()
    const cards = hh.bridge.ctx.undoCards as unknown as { onResolved: (...a: unknown[]) => Promise<void> }
    const real = cards.onResolved.bind(cards)
    let open: () => void = () => {}
    const gate = new Promise<void>((res) => {
      open = res
    })
    cards.onResolved = async (...a) => {
      await gate
      return real(...a)
    }
    const f = await hh.app.sendUndoRequest('general', id)
    const res = await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    // the result is out while the restore has not started: the file is still as the turn left it
    expect(res.ok).toBe(true)
    expect(readFileSync(join(r, 'a.txt'), 'utf8')).toBe('edited\n')
    open()
    await waitFor(() => readFileSync(join(r, 'a.txt'), 'utf8') === 'a\n', 8000, 'the file back')
  })

  test('the request replayed while the first is mid-restore (a restart) starts no second restore', async () => {
    const { hh, id } = await setup()
    const cards = hh.bridge.ctx.undoCards as unknown as { onResolved: (...a: unknown[]) => Promise<void> }
    let calls = 0
    // the first restore never finishes: the process "died" in it
    cards.onResolved = async () => {
      calls++
      await new Promise(() => {})
    }
    const f = await hh.app.sendUndoRequest('general', id)
    await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    expect(calls).toBe(1)
    await onUndoRequest(hh.bridge.ctx, f as never, () => {})
    expect(calls).toBe(1)
    expect(undoCards(hh)).toHaveLength(0)
  })

  test('a restart in the middle of a passed undo: recovery says so in the thread and sends no card.update', async () => {
    const { hh, id } = await setup()
    const cards = hh.bridge.ctx.undoCards as unknown as {
      onResolved: (...a: unknown[]) => Promise<void>
      recover(): Promise<void>
    }
    cards.onResolved = async () => {} // the process "died" after the approval: the row stays resolved
    const f = await hh.app.sendUndoRequest('general', id)
    await hh.relay.expectFrame('undo.request.result', (x) => x.control_id === f.control_id, {
      direction: 'from_bridge',
    })
    await waitFor(() => hh.bridge.ctx.ledger.list('resolved').length === 1, 4000, 'the resolved row')
    // a new process: nothing in memory, only the ledger
    const Fresh = (hh.bridge.ctx.undoCards as object).constructor as new (ctx: unknown) => typeof cards
    await new Fresh(hh.bridge.ctx).recover()
    expect(systemLines(hh).some((t) => t.includes('restarted during the undo'))).toBe(true)
    expect(fromBridge(hh, 'card.update')).toHaveLength(0)
    expect(hh.bridge.ctx.ledger.list('resolved')).toHaveLength(0)
  })
})

describe('a second tap while a restore runs (#1562)', () => {
  const RUNNING = 'An undo is already running here. It will finish first.'
  // holds the restore open (or makes it throw), counting how many reach the restore step
  function holdRestores(hh: Harness, mode: 'wait' | 'throw') {
    const undo = hh.bridge.ctx.undo
    if (!undo) throw new Error('undo is not wired')
    const real = undo.restoring.hold.bind(undo.restoring)
    const seen = { starts: 0, open: () => {} }
    const gate = new Promise<void>((res) => {
      seen.open = res
    })
    undo.restoring.hold = (async (folder: string, fn: () => Promise<unknown>) => {
      seen.starts++
      if (mode === 'throw') throw new Error('disk went away')
      await gate
      return real(folder, fn)
    }) as never
    return { seen, restore: () => (undo.restoring.hold = real as never) }
  }
  const resultOf = (hh: Harness, controlId: string) =>
    hh.relay.expectFrame('undo.request.result', (x) => x.control_id === controlId, { direction: 'from_bridge' })

  test(
    'two requests while the first restore is held open: one restore runs, the second is told one is running',
    async () => {
      const { hh, r, id } = await setup()
      const { seen } = holdRestores(hh, 'wait')
      const first = await hh.app.sendUndoRequest('general', id)
      expect((await resultOf(hh, first.control_id)).ok).toBe(true)
      await waitFor(() => seen.starts === 1, 8000, 'the first restore to start')
      const second = await hh.app.sendUndoRequest('general', id) // a new control id, as a second tap sends
      const res = await resultOf(hh, second.control_id)
      expect(res.ok).toBe(false)
      expect(res.text).toBe(RUNNING)
      expect(seen.starts).toBe(1)
      seen.open()
      await waitFor(() => readFileSync(join(r, 'a.txt'), 'utf8') === 'a\n', 8000, 'the file back')
      expect(seen.starts).toBe(1) // exactly one restore ran
      // it ended: the next request is judged on its merits again (the files already match), not told one is running
      await waitFor(
        () =>
          hh.bridge.ctx.store
            .page({ thread_id: 'general', limit: 50 })
            .messages.some((m) => m.text?.startsWith('Undo done')),
        8000,
        'the result line',
      )
      const third = await hh.app.sendUndoRequest('general', id)
      expect((await resultOf(hh, third.control_id)).text).toBe('Nothing to undo: the files already match.')
    },
    t(90_000),
  )

  test('a restore that throws clears the guard: the next undo is not refused', async () => {
    const { hh, r, id } = await setup()
    const held = holdRestores(hh, 'throw')
    const first = await hh.app.sendUndoRequest('general', id)
    await resultOf(hh, first.control_id)
    await waitFor(() => held.seen.starts === 1, 8000, 'the failing restore')
    held.restore()
    const second = await hh.app.sendUndoRequest('general', id)
    const res = await resultOf(hh, second.control_id)
    expect(res.text).not.toBe(RUNNING)
    await waitFor(() => readFileSync(join(r, 'a.txt'), 'utf8') === 'a\n', 8000, 'the second restore ran')
  })

  test('a failing lookup in the fast path falls back to the lane: the request is answered and later frames still run', async () => {
    const { hh, r, id } = await setup()
    const cards = hh.bridge.ctx.undoCards as unknown as { undoRunningFor: () => boolean }
    cards.undoRunningFor = () => {
      throw new Error('database is locked')
    }
    const f = await hh.app.sendUndoRequest('general', id)
    expect((await resultOf(hh, f.control_id)).ok).toBe(true)
    await waitFor(() => readFileSync(join(r, 'a.txt'), 'utf8') === 'a\n', 8000, 'the file back')
    await hh.app.sendMessage('general', 'and one more')
    await hh.waitNotes(2)
  })

  test('the fast path only answers a refusal: if the restore ended before the job ran, it goes back to the lane', async () => {
    const { hh, id } = await setup({ grant: false })
    let asked = 0
    const requeued: string[] = []
    // a frame as Inbound hands it over once the owner check has passed; nothing is running, so there is nothing to refuse
    const frame = {
      v: 1,
      type: 'undo.request',
      id: newUlid(),
      ts: new Date().toISOString(),
      control_id: newUlid(),
      thread_id: 'general',
      message_id: id,
    }
    await onUndoRequest(hh.bridge.ctx, frame as never, () => asked++, { requeue: () => requeued.push('back') } as never)
    expect(requeued).toEqual(['back'])
    expect(hh.bridge.ctx.store.kvGet(`urq:${frame.control_id}`)).toBeUndefined() // nothing answered
    expect(asked).toBe(0) // finish not called by the handed-back call
  })
})
