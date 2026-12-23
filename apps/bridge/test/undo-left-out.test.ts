// A file the point could not save is never offered for deletion, and when Talos can't tell, it deletes nothing (#2182).
// The card tests go the owner's way: a message, the router's own undo point, the turn's edits, "Undo to here", the card,
// the approval.
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type CardT, UNDO_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type UndoPointRow, UndoPoints } from '../src/undo/points.ts'
import { applyRestore, planRestore, type TrustCache, UNDO_DELETES } from '../src/undo/restore.ts'
import { type Snapshot, type SnapshotOpts, snapshotFolder } from '../src/undo/snapshot.ts'
import { type Harness, pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'
import { undoOn } from './undo-on.ts'

undoOn()

// deleting in an undo is off (undo-no-delete.test.ts); these tests cover how it judges a file for when it is back (#2186)
beforeAll(() => {
  UNDO_DELETES.on = true
})
afterAll(() => {
  UNDO_DELETES.on = false
})

let h: Harness | undefined
const made: string[] = []
const locked: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of locked.splice(0)) chmodSync(d, 0o755)
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

const folder = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-left-')))
  made.push(d)
  return d
}
const git = (cwd: string, ...args: string[]) => {
  const who = ['-c', 'user.name=Alex Example', '-c', 'user.email=alex@example.com']
  const r = spawnSync('git', [...who, ...args], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const commitAll = (d: string) => {
  git(d, 'init', '-q', '-b', 'main')
  git(d, 'add', '-A')
  git(d, 'commit', '-q', '-m', 'one')
}
const put = (d: string, p: string, text: string) => {
  mkdirSync(dirname(join(d, p)), { recursive: true })
  writeFileSync(join(d, p), text)
}
const read = (p: string) => readFileSync(p, 'utf8')

const LEFT = "Talos couldn't save every file, so it won't delete any. New files stay."

// ---- a point and its plan -------------------------------------------------------------------------------------------

type Kind = 'git' | 'copy'
const seams = () => ({
  probe: async () => true,
  fsTypeOf: async () => 'apfs',
  trustCache: new Map() as TrustCache,
})

function fresh(kind: Kind): string {
  const d = folder()
  put(d, 'a.txt', 'a\n')
  if (kind === 'git') commitAll(d)
  return d
}

/** A point of `d` as the bridge records it, its time taken when the snapshot has ended. */
async function point(d: string, hooks: Partial<SnapshotOpts> = {}) {
  const db = new Database(':memory:')
  const points = new UndoPoints(db)
  const undoDir = folder()
  const s = await snapshotFolder({ folder: d, thread: 'main', turn: 'm_1', undoDir, ...hooks })
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot: s, at: Date.now() })
  const row = points.get('m_1') as UndoPointRow
  await Bun.sleep(50) // past the file system's coarse clock: what follows is the turn's
  const opts = { ...seams(), undoDir }
  const plan = async (r: UndoPointRow = row) => {
    const p = await planRestore(r, opts)
    if (!p.ok) throw new Error(p.why)
    return p
  }
  return { db, points, row, s, opts, plan }
}

for (const kind of ['git', 'copy'] as const)
  describe(`${kind} point`, () => {
    test('a file left out: no new file is offered, though the left-out one is untouched, and an approval deletes none', async () => {
      const d = fresh(kind)
      put(d, 'x', 'twice')
      linkSync(join(d, 'x'), join(d, 'y'))
      const { row, opts, plan } = await point(d)
      put(d, 'new.txt', 'new')
      const p = await plan()
      expect(p).toMatchObject({ extra: [], leftInPlace: ['new.txt'], noDeletes: { why: 'not_saved_all' } })
      await applyRestore(row, { ...opts, deletes: ['new.txt'] })
      expect(existsSync(join(d, 'new.txt'))).toBe(true)
    })
  })

// ---- the owner's way ------------------------------------------------------------------------------------------------

/** The owner writes in a thread whose folder is `d`; the router takes the point; then the session is idle again. */
async function pointed(d: string, snapshot?: (o: SnapshotOpts) => Promise<Snapshot>) {
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', UNDO_FEATURE] },
    bridge: { undo: { agentDir: d, ...(snapshot ? { snapshot } : {}) } },
  })
  const hh = h
  const cards = hh.bridge.ctx.undoCards
  if (!cards) throw new Error('undo is off')
  cards.seams = seams()
  const sent = await hh.app.sendMessage('general', 'tidy this folder please')
  await hh.waitNotes(1)
  const id = sent.client_msg_id as string
  const points = new UndoPoints(hh.bridge.ctx.store.db)
  await waitFor(() => points.get(id) !== undefined, 8000, "the router's point")
  const mod = hh.bridge.ctx.mod
  const base = mod.turnStarts()
  mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: false }) as never
  mod.turnStarts = () => base + 1
  await Bun.sleep(50)
  const db = hh.bridge.ctx.store.db
  return { hh, id, db, row: points.get(id) as UndoPointRow }
}

/** "Undo to here": the card as it is shown, and its approval. */
async function propose(hh: Harness, id: string) {
  const r = await hh.bridge.ctx.undoCards?.propose(id)
  if (!r?.ok) throw new Error(`no card: ${JSON.stringify(r)}`)
  const find = (type: string, f: (x: Record<string, unknown>) => boolean) =>
    hh.relay.frames.find((x) => x.direction === 'from_bridge' && x.raw.type === type && f(x.raw))?.raw
  const shown = () => find('card.create', (x) => (x.card as CardT).id === r.cardId)?.card as CardT | undefined
  await waitFor(() => shown() !== undefined, 4000, 'the card')
  const card = shown() as CardT
  const approve = async () => {
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    const end = () => find('card.update', (x) => x.card_id === r.cardId && (x.state === 'done' || x.state === 'failed'))
    await waitFor(() => end() !== undefined, 6000, 'the card to finish')
    expect(end()?.state).toBe('done')
  }
  const box = card.fields.find((f) => f.key === 'delete')
  return { card, box, approve }
}
/** The sentence is the second paragraph, above every list, and nowhere else. */
function saysAtTheTop(card: CardT, sentence: string) {
  const parts = (card.body ?? '').split('\n\n')
  expect(parts[1]).toBe(sentence)
  expect(parts.filter((p) => p.includes(sentence))).toHaveLength(1)
}

// whatever the reason a file was left out, the card offers no deletion and every byte stays
describe('a file left out for any reason', () => {
  setDefaultTimeout(t(60_000) * 3)

  /** The owner's way: the point, the turn's move, an edit so that there is a card, the card and its approval. */
  async function noDeletion(d: string, turn: () => void, hooks: Partial<SnapshotOpts> = {}) {
    const { hh, id, db, row } = await pointed(d, (o) => snapshotFolder({ ...o, ...hooks }))
    expect(row.state).toBe('ready')
    expect(row.linked_json).not.toBeNull()
    turn()
    put(d, 'a.txt', 'edited')
    const c = await propose(hh, id)
    expect(c.box).toBeUndefined()
    saysAtTheTop(c.card, LEFT)
    await c.approve()
    expect(read(join(d, 'a.txt'))).toBe('a\n')
    return { db }
  }

  const eio = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })

  test('git point: an open that fails with EIO (a file that is only in the cloud) is recorded', async () => {
    const d = fresh('git')
    put(d, 'cloud.doc', 'in the cloud')
    const openSeams = {
      platform: process.platform,
      open: async (p: string, flags: number) => {
        if (p.endsWith('cloud.doc')) throw eio()
        return open(p, flags)
      },
    }
    await noDeletion(d, () => renameSync(join(d, 'cloud.doc'), join(d, 'moved.doc')), { openSeams })
    expect(read(join(d, 'moved.doc'))).toBe('in the cloud')
  })

  test('copy point: a read that fails with EIO refuses the whole point', async () => {
    const d = fresh('copy')
    put(d, 'cloud.doc', 'in the cloud')
    const beforeOpen = () => {
      throw eio()
    }
    const { row } = await point(d, { beforeOpen })
    expect(row.state).toBe('not_saved')
  })
})
