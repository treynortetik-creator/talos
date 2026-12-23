// A git point keeps a repository inside the folder as its commit id only, or not at all (one git ignores, or one cloned
// later), so an edit in there cannot be undone. Everything "Undo to here" says must say so, whatever else the turn did: the
// answer when nothing comes back, the card, its result, and the lines the thread gets when undos are always allowed.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type CardT, UNDO_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { UndoPoints } from '../src/undo/points.ts'
import { type Harness, pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'
import { undoOn } from './undo-on.ts'

undoOn()
setDefaultTimeout(t(53_000) * 3)
let h: Harness | undefined
const made: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=Alex Example', '-c', 'user.email=alex@example.com', ...args], { cwd })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
}
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'talos-undo-nested-')))
  made.push(dir)
  return dir
}
/** A repository at `dir` holding index.html, with one commit unless `commit` is false. */
function innerRepo(dir: string, commit = true) {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'index.html'), 'before\n')
  if (!commit) return
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'one')
}

type Setup = { inner?: string[]; ignore?: string; grant?: boolean; before?: (dir: string) => void }

/** Main's folder is a repo with projects cloned into it; the owner's message has its point, and the turn is over. */
async function setup({ inner = ['site'], ignore, grant, before }: Setup = {}) {
  const dir = tempDir()
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'notes.txt'), 'before\n')
  if (ignore) writeFileSync(join(dir, '.gitignore'), ignore)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'one')
  for (const name of inner) innerRepo(join(dir, name))
  before?.(dir)
  h = await startHarness({
    relay: { relayFeatures: ['schedules/1', UNDO_FEATURE] },
    bridge: { undo: { agentDir: dir } },
    ...(grant
      ? { config: ((c: object) => ({ ...c, always_allow: [{ kind: 'undo', destination: null }] })) as never }
      : {}),
  })
  const hh = h
  const cards = hh.bridge.ctx.undoCards
  if (!cards) throw new Error('no undo cards')
  cards.seams = { probe: async () => true, fsTypeOf: async () => 'apfs', trustCache: new Map() }
  const sent = await hh.app.sendMessage('general', 'change the headline on my site')
  await hh.waitNotes(1)
  const id = sent.client_msg_id as string
  const row = new UndoPoints(hh.bridge.ctx.store.db).get(id)
  expect(row).toMatchObject({ kind: 'git', state: 'ready' })
  const turns = hh.bridge.ctx.mod.turnStarts()
  hh.bridge.ctx.mod.liveState = () => ({ session_id: 's', source: 'cli', capabilities: [], busy: false }) as never
  hh.bridge.ctx.mod.turnStarts = () => turns + 1
  const edit = (name: string) => writeFileSync(join(dir, name), 'edited\n')
  /** The answer when no card is made. */
  const refusal = async () => {
    const r = await cards.propose(id)
    if (r.ok) throw new Error('a card with nothing to do')
    return r.why
  }
  const system = () =>
    hh.bridge.ctx.store
      .page({ thread_id: 'general', limit: 50 })
      .messages.filter((m) => m.author === 'system')
      .map((m) => m.text ?? '')
  return { hh, dir, cards, id, row, edit, refusal, system }
}

async function cardOf(hh: Harness): Promise<CardT> {
  const created = () => hh.relay.frames.find((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
  await waitFor(() => created() !== undefined, 6000, 'the undo card')
  return created()?.raw.card as CardT
}

describe('nothing comes back: the answer names the repository, and never says the files match', () => {
  test('the turn edited only the repository inside', async () => {
    const { dir, edit, refusal } = await setup()
    edit('site/index.html')
    const why = await refusal()
    expect(readFileSync(join(dir, 'site/index.html'), 'utf8')).toBe('edited\n') // the edit is still there
    expect(why).not.toContain('the files already match')
    expect(why).toContain('(site)')
  })
})

describe('files come back', () => {
  test('the card and its result both say the repository inside is not undone', async () => {
    const { hh, dir, cards, id, edit } = await setup()
    edit('site/index.html')
    edit('notes.txt')
    const r = await cards.propose(id)
    if (!r.ok) throw new Error(r.why)
    const card = await cardOf(hh)
    expect(card.body).toContain('Not undone')
    expect(card.body).toMatch(/^ {2}site$/m)
    expect(card.body).not.toContain('goes back, whoever made it.') // not without the exception
    await pushCardResolvePastRelay(hh, card, card.payload_hash, 'primary')
    const done = () =>
      hh.relay.frames.find(
        (f) => f.direction === 'from_bridge' && f.raw.type === 'card.update' && f.raw.state === 'done',
      )
    await waitFor(() => done() !== undefined, 6000, 'the result')
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('before\n')
    expect((done()?.raw.result as { text: string } | undefined)?.text).toContain('(site)')
  })
})
