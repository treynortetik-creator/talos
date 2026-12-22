// gate-reads: apps/bridge/src/*
// Undo removes no file and no folder (#2182): a point can miss a file without knowing it, and nothing keeps what is deleted.
// The switch is UNDO_DELETES in restore.ts, asked where files are unlinked, so no plan, old card or list gets past it.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { bindingFrom, type CardT, editedHash, payloadHash, UNDO_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type UndoPointRow, UndoPoints } from '../src/undo/points.ts'
import { applyRestore, planRestore, type TrustCache, UNDO_DELETES } from '../src/undo/restore.ts'
import { type SnapshotOpts, snapshotFolder } from '../src/undo/snapshot.ts'
import { type Harness, pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'
import { undoOn } from './undo-on.ts'

undoOn()

let h: Harness | undefined
const made: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const folder = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-keep-')))
  made.push(d)
  return d
}
const git = (cwd: string, ...args: string[]) => {
  const who = ['-c', 'user.name=Alex Example', '-c', 'user.email=alex@example.com']
  const r = spawnSync('git', [...who, ...args], { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
}
const put = (d: string, p: string, text: string) => {
  mkdirSync(dirname(join(d, p)), { recursive: true })
  writeFileSync(join(d, p), text)
}
const read = (d: string, p: string) => readFileSync(join(d, p), 'utf8')
/** Every name under `d`, folders too, the repository's own aside. */
const names = (d: string, at = ''): string[] =>
  readdirSync(join(d, at), { withFileTypes: true })
    .filter((e) => e.name !== '.git')
    .flatMap((e) => {
      const p = at ? `${at}/${e.name}` : e.name
      return e.isDirectory() ? [`${p}/`, ...names(d, p)] : [p]
    })
    .sort()

const KINDS = ['git', 'copy'] as const
function fresh(kind: (typeof KINDS)[number], files: Record<string, string>): string {
  const d = folder()
  for (const [p, text] of Object.entries(files)) put(d, p, text)
  if (kind === 'git') {
    git(d, 'init', '-q', '-b', 'main')
    git(d, 'add', '-A')
    git(d, 'commit', '-q', '-m', 'one')
  }
  return d
}
const seams = () => ({ probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() as TrustCache })

async function point(d: string, hooks: Partial<SnapshotOpts> = {}) {
  const points = new UndoPoints(new Database(':memory:'))
  const undoDir = folder()
  await Bun.sleep(20)
  const snapshot = await snapshotFolder({ folder: d, thread: 'main', turn: 'm_1', undoDir, ...hooks })
  points.record({ message_id: 'm_1', thread_id: 'main', turn: 'm_1', snapshot, at: Date.now() })
  const row = points.get('m_1') as UndoPointRow
  expect(row.state).toBe('ready')
  await Bun.sleep(50)
  const opts = { ...seams(), undoDir }
  /** An approval whose list names everything there is now, folders and odd spellings too. */
  const undo = async () => {
    const deletes = names(d).flatMap((p) => [p, p.replace(/\/$/, ''), `./${p}`, join(d, p)])
    const r = await applyRestore(row, { ...opts, deletes })
    if (!r.ok) throw new Error(r.why)
    return r
  }
  return { row, opts, undo }
}

test('the switch is off, and no source file turns it on', () => {
  expect(UNDO_DELETES.on).toBe(false)
  const src = join(import.meta.dir, '..', 'src')
  const users = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((p) => p.endsWith('.ts'))
    .filter((p) => /UNDO_DELETES\s*(\.on|\[[^\]]*\])\s*=[^=]|UNDO_DELETES\s*=\s*\{\s*on:\s*true/.test(read(src, p)))
  expect(users).toEqual([])
})

for (const kind of KINDS)
  describe(`${kind} point: nothing the owner has is removed`, () => {
    test('a list that names every file and folder there is', async () => {
      const d = fresh(kind, { 'a.txt': 'saved', 'sub/b.txt': 'saved too' })
      const { row, opts, undo } = await point(d)
      put(d, 'a.txt', 'the turn’s edit')
      put(d, 'new.txt', 'new')
      put(d, 'made/deep/x.txt', 'new in a new folder')
      mkdirSync(join(d, 'empty'))
      symlinkSync('a.txt', join(d, 'link'))
      const before = names(d)
      expect(await planRestore(row, opts)).toMatchObject({ extra: [], noDeletes: { why: 'off' } })
      expect(await undo()).toMatchObject({ rewritten: ['a.txt'], deleted: [] })
      expect(names(d)).toEqual(before)
      expect([read(d, 'a.txt'), read(d, 'new.txt'), read(d, 'made/deep/x.txt')]).toEqual([
        'saved',
        'new',
        'new in a new folder',
      ])
    })

    test('a file replaced by a folder: the folder and what is in it stay, and the file is named as blocked', async () => {
      const d = fresh(kind, { 'a.txt': 'a', notes: 'my notes' })
      const { undo } = await point(d)
      rmSync(join(d, 'notes'))
      put(d, 'notes/one.md', 'part one')
      expect(await undo()).toMatchObject({ blocked: ['notes'], deleted: [], recreated: [] })
      expect(read(d, 'notes/one.md')).toBe('part one')
    })

    test('a file replaced by an empty folder, or by a link to a folder: it stays', async () => {
      const d = fresh(kind, { 'a.txt': 'a', one: '1', two: '2' })
      const other = folder()
      put(other, 'keep.txt', 'outside')
      const { undo } = await point(d)
      rmSync(join(d, 'one'))
      mkdirSync(join(d, 'one'))
      rmSync(join(d, 'two'))
      symlinkSync(other, join(d, 'two'))
      await undo()
      expect(statSync(join(d, 'one')).isDirectory()).toBe(true)
      expect(names(other)).toEqual(['keep.txt'])
      expect(read(other, 'keep.txt')).toBe('outside')
    })

    test('a folder replaced by a file, or by a link: that stays, and the files of the folder are blocked', async () => {
      const d = fresh(kind, { 'a.txt': 'a', 'one/x.txt': 'x', 'two/y.txt': 'y' })
      const other = folder()
      put(other, 'y.txt', 'outside')
      const { undo } = await point(d)
      rmSync(join(d, 'one'), { recursive: true })
      put(d, 'one', 'now a file')
      rmSync(join(d, 'two'), { recursive: true })
      symlinkSync(other, join(d, 'two'))
      const r = await undo()
      expect([...r.blocked].sort()).toEqual(['one/x.txt', 'two/y.txt'])
      expect(read(d, 'one')).toBe('now a file')
      expect(lstatSync(join(d, 'two')).isSymbolicLink()).toBe(true)
      expect(read(other, 'y.txt')).toBe('outside')
    })

    test('the turn’s own edit is still undone, and so is a changed mode', async () => {
      const d = fresh(kind, { 'a.txt': 'saved', 'run.sh': 'echo hi\n' })
      const { undo } = await point(d)
      chmodSync(join(d, 'run.sh'), 0o755) // the content and its date are as they were
      put(d, 'a.txt', 'edited')
      const r = await undo()
      expect(r.blocked).toEqual([])
      expect(statSync(join(d, 'run.sh')).mode & 0o111).toBe(0)
      expect(read(d, 'a.txt')).toBe('saved')
    })
  })

describe('the point’s folder is now a link to another one: nothing is written there', () => {
  const gives = async (d: string, other: string, p: Awaited<ReturnType<typeof point>>) => {
    const why = 'The folder now leads to another place than when this undo point was made.'
    expect(await planRestore(p.row, p.opts)).toEqual({ ok: false, why })
    expect(await applyRestore(p.row, { ...p.opts, deletes: ['new.txt'] })).toEqual({ ok: false, why })
    expect([read(other, 'README.md'), read(other, 'new.txt')]).toEqual(['OTHER PROJECT', 'new'])
    expect(lstatSync(d).isSymbolicLink()).toBe(true)
  }

  test('a copy point', async () => {
    const d = fresh('copy', { 'README.md': 'mine' })
    const p = await point(d)
    const other = fresh('copy', { 'README.md': 'OTHER PROJECT', 'new.txt': 'new' })
    rmSync(d, { recursive: true })
    symlinkSync(other, d)
    await gives(d, other, p)
  })

  test('a git point, and the other folder is a worktree of the same repository, which has the point', async () => {
    const main = fresh('git', { 'README.md': 'mine' })
    const d = join(folder(), 'wt')
    const other = join(folder(), 'wt')
    git(main, 'worktree', 'add', '-q', '-b', 'one', d)
    git(main, 'worktree', 'add', '-q', '-b', 'two', other)
    const p = await point(d)
    put(other, 'README.md', 'OTHER PROJECT')
    put(other, 'new.txt', 'new')
    rmSync(d, { recursive: true })
    symlinkSync(other, d)
    await gives(d, other, p)
  })

  test('a folder above it is the link', async () => {
    const top = folder()
    put(top, 'a/proj/README.md', 'mine')
    put(top, 'b/proj/README.md', 'OTHER PROJECT')
    put(top, 'b/proj/new.txt', 'new')
    const p = await point(join(top, 'a', 'proj'))
    rmSync(join(top, 'a'), { recursive: true })
    symlinkSync(join(top, 'b'), join(top, 'a'))
    expect(await applyRestore(p.row, { ...p.opts, deletes: [] })).toMatchObject({ ok: false })
    expect(read(top, 'b/proj/README.md')).toBe('OTHER PROJECT')
  })

  test('a thread folder that was a link all along is undone as before', async () => {
    const d = fresh('copy', { 'README.md': 'mine' })
    const link = join(folder(), 'proj')
    symlinkSync(d, link)
    const p = await point(link)
    put(d, 'README.md', 'edited')
    expect(await applyRestore(p.row, { ...p.opts, deletes: [] })).toMatchObject({ ok: true, rewritten: ['README.md'] })
    expect(read(d, 'README.md')).toBe('mine')
  })
})

test('a copy point: a file written to while it was read is left as it is now, never replaced by the half-read copy', async () => {
  const d = fresh('copy', { 'a.txt': 'a', 'draft.md': 'old draft' })
  const { row, opts, undo } = await point(d)
  const torn = { ...row, linked_json: JSON.stringify(['draft.md']) } // as snapshot-copy.ts records it, the copy still there
  put(d, 'draft.md', 'CURRENT')
  put(d, 'a.txt', 'edited')
  const r = await applyRestore(torn, { ...opts, deletes: [] })
  expect(r).toMatchObject({ ok: true, rewritten: ['a.txt'], recreated: [] })
  expect(read(d, 'draft.md')).toBe('CURRENT')
  await undo() // the same point without that mark puts it back: the mark is what keeps it
  expect(read(d, 'draft.md')).toBe('old draft')
})

describe('the card', () => {
  setDefaultTimeout(t(60_000) * 3)
  const LINE = "Undo doesn't delete files for now. New files stay."

  async function pointed(d: string) {
    h = await startHarness({
      relay: { relayFeatures: ['schedules/1', UNDO_FEATURE] },
      bridge: { undo: { agentDir: d } },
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
    return { hh, id }
  }
  const frame = (hh: Harness, type: string, f: (x: Record<string, unknown>) => boolean) =>
    hh.relay.frames.find((x) => x.direction === 'from_bridge' && x.raw.type === type && f(x.raw))?.raw
  async function shown(hh: Harness, id: string) {
    const r = await hh.bridge.ctx.undoCards?.propose(id)
    if (!r?.ok) throw new Error(`no card: ${JSON.stringify(r)}`)
    const get = () => frame(hh, 'card.create', (x) => (x.card as CardT).id === r.cardId)?.card as CardT | undefined
    await waitFor(() => get() !== undefined, 4000, 'the card')
    return get() as CardT
  }
  const ended = async (hh: Harness, id: string) => {
    const get = () => frame(hh, 'card.update', (x) => x.card_id === id && (x.state === 'done' || x.state === 'failed'))
    await waitFor(() => get() !== undefined, 6000, 'the card to finish')
    return get() as { state: string; result: { text: string } }
  }

  for (const kind of KINDS)
    test(`${kind}: no Delete box, one line near the top, and the new files stay`, async () => {
      const d = fresh(kind, { 'a.txt': 'saved' })
      const { hh, id } = await pointed(d)
      put(d, 'made.txt', 'by the turn')
      const only = await hh.bridge.ctx.undoCards?.propose(id)
      expect(only).toEqual({
        ok: false,
        why: "Nothing to put back: the files already match. 1 new file stays: undo doesn't delete files for now.",
      })
      put(d, 'a.txt', 'edited')
      const card = await shown(hh, id)
      expect([card.fields, card.allow_edit]).toEqual([[], false])
      const parts = (card.body ?? '').split('\n\n')
      expect([parts[1], parts.filter((p) => p.includes(LINE)).length]).toEqual([LINE, 1])
      await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
      expect((await ended(hh, card.id)).state).toBe('done')
      expect([names(d), read(d, 'a.txt')]).toEqual([['a.txt', 'made.txt'], 'saved'])
    })

  for (const kind of KINDS)
    for (const edited of [undefined, 'typed.txt\nmade.txt\na.txt'])
      test(`${kind}: a card from 0.1.42 with a Delete box, ${edited ? 'edited' : 'as it is'}, deletes nothing and says so`, async () => {
        const d = fresh(kind, { 'a.txt': 'saved' })
        const { hh, id } = await pointed(d)
        put(d, 'a.txt', 'edited')
        put(d, 'made.txt', 'by the turn')
        put(d, 'typed.txt', 'by the turn')
        const now = await shown(hh, id)
        // the card as 0.1.42 drew it: the same binding with an editable list of files to delete
        const box = {
          key: 'delete',
          label: 'Delete these new files',
          value: 'made.txt',
          editable: true,
          multiline: true,
        }
        const old: CardT = { ...now, id: 'c_01JBF3V7Q8K2M4N6P8R0S9T9T8', fields: [box], allow_edit: true }
        old.payload_hash = payloadHash(bindingFrom(old))
        hh.bridge.ctx.ledger.create(old, 'bridge')
        const edits = edited ? { fields: [{ key: 'delete', value: edited }] } : undefined
        const extra = edits ? { edited: edits, edited_hash: editedHash(bindingFrom(old), edits) } : undefined
        await pushCardResolvePastRelay(hh, old, old.payload_hash, 'primary', extra)
        const end = await ended(hh, old.id)
        expect(end.state).toBe('done')
        expect(end.result.text).toBe("1 file back, 0 deleted. New files stay: undo doesn't delete files for now.")
        expect([names(d), read(d, 'a.txt')]).toEqual([['a.txt', 'made.txt', 'typed.txt'], 'saved'])
      })

  test('the photo case of #2182: both names stay in the renamed folder', async () => {
    const d = fresh('copy', { 'photos/beach.jpg': 'the only beach photo', 'a.txt': 'saved' })
    linkSync(join(d, 'photos', 'beach.jpg'), join(d, 'photos', 'cover.jpg'))
    const { hh, id } = await pointed(d)
    renameSync(join(d, 'photos'), join(d, 'pictures'))
    put(d, 'a.txt', 'edited')
    const card = await shown(hh, id)
    expect(card.fields).toEqual([])
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    await ended(hh, card.id)
    expect([read(d, 'pictures/beach.jpg'), read(d, 'pictures/cover.jpg')]).toEqual([
      'the only beach photo',
      'the only beach photo',
    ])
  })
})
