// A folder dropped on a thread in the Mac app (frames-files-folder.ts): counted, then copied into the thread's folder.
// - Who reads it: only the Mac app. The drop gives the right to that one folder to the app and to what it starts; the bridge (launchd's
//   child) has none, and its first look would make macOS ask about "bun". So the bridge never opens, lists or looks up the dropped folder:
//   it asks the app by the drop's id (`folder-drop-request.json`), and the app runs this same code as its own child (`talos-app
//   folder-drop`, folderDropForApp) with the path from its own memory. The child counts, or copies into the staging folder, and answers in
//   `folder-drops/<request id>.json`. The thread's folder is only ever touched by the bridge.
// - Who may ask: only the Mac app on this very Mac. The request carries a random id of a drop it took itself; a phone, or another Mac, has
//   no way to know one. No session may read or write the files between the two (guards/rules.ts).
// - The source: the very folder that Mac app saw (path and inode), never a link, never hidden or in a refused place
//   (FilesService.droppedFolder, the Files pane's own rules), and not overlapping the thread's folder.
// - What stays out, and is only counted: links, anything that is not a plain file or folder, whatever the Files pane hides, what a
//   lead's marker at, above or below the folder protects, instruction files, and key files. A file with a second name on the disk is
//   an ordinary file here (Photos and backups make those).
// - The bridge checks the finished copy itself before it moves it (checkCopy): it walks it by the same rules, and it must hold exactly
//   what the answer lists. The refused places are checked on the paths the answer names, without a look at the disk.
// - The yes is for what the card showed: a copy is only made of the list that was counted, file by file. If the folder has changed since,
//   nothing is copied and the answer is a new count, which the card asks about again.
// - Each file is read through one handle opened with no link followed anywhere in its path (safe-open.ts).
// - The copy is made under the Talos home, where no agent can reach it, and moved into the thread's folder in one step into a
//   folder this call has just created. So there is never half a folder, and nothing that is there is ever overwritten.
// - Never an endless wait: while the child gets on it says so (`<request id>.busy`); STILL_MS without a step ends it with a plain sentence.
// LIMIT, said in docs/SECURITY.md: a password inside an ordinary file is not noticed.
import { createHash } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  type Dirent,
  existsSync,
  promises as fsp,
  fstatSync,
  mkdirSync,
  read,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  write,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
  FILES_FOLDER_ANSWER_MS,
  FILES_FOLDER_COUNT_MS,
  FILES_FOLDER_KEEP_FREE_BYTES,
  FILES_FOLDER_MAX_BYTES,
  FILES_FOLDER_MAX_DEPTH,
  FILES_FOLDER_MAX_FILES,
  FILES_NAME_MAX,
  FILES_PUT_CLASH_MAX,
  FILES_PUT_REFUSED_NAMES,
  type FrameOf,
  filesNameHidden,
  newUlid,
  FILES_FOLDER_WORDING as W,
} from '@talos-app/protocol'
import { foldPath } from '../folders/service.ts'
import { writeJsonAtomic } from '../fsutil.ts'
import { LEAD_MARKER } from '../lead/init.ts'
import type { Logger } from '../log.ts'
import { openLooked, openResolvedNoFollow } from '../safe-open.ts'
import { readSmallFile } from '../small-file.ts'
import { ReadError } from '../v2-seams.ts'
import { foldName, plainUploadName } from './put.ts'

type Envelope = 'v' | 'id' | 'ts' | 'type' | 'relay' | 'request_id'
export type FilesFolderResultBody = Omit<FrameOf<'files.folder_result'>, Envelope>

export type FolderDropDeps = {
  /** The thread's folder and which names it takes (FilesService.fencedDir). */
  fencedDir(threadId: string, dir: string): Promise<{ dir: string; allows(name: string): boolean }>
  /** True for a path in a refused place. Only the text of the path counts: nothing is looked up on the disk. */
  refuses(path: string): boolean
  /** The question to the Mac app. */
  request: string
  /** Where a copy is made before it is moved, with the answers beside it: a folder of Talos's own. */
  staging: string
  /** Free bytes on the disk that holds `path` (tests pass their own). */
  freeBytes?: (path: string) => Promise<number>
  now?: () => number
  /** Where the bridge writes why a drop failed. */
  log?: Logger
  /** Shorter waits for a test: for the app to take the question, and for its next step. */
  takeMs?: number
  stillMs?: number
}

/** What the app hands its child: the bridge's request, plus where the folder is from the app's own memory of the drop. */
export type AppAsk = {
  id: string
  op: 'count' | 'copy'
  /** For a copy: the counted list; a folder that differs from it is counted again, not copied. */
  list?: string
  /** The bridge's own Claude folder, when it is set to another place than the usual one: refused as well. */
  claude_dir?: string
  until_ms: number
  path: string
  file_id: string
}
/** A folder as the app's child read it. `stage` names the staging folder that holds the copy, when one was made. */
type Got = {
  real: string
  found: Kept[]
  files: number
  bytes: number
  leftOut: number
  list: string
  stage?: string
}

export type DropSource = {
  real: string
  refuses(path: string): boolean
  /** What the lead markers in these folders protect. Throws when one of them can't be read. */
  under(dirs: string[]): Promise<(path: string) => boolean>
}
type Ask = Pick<FrameOf<'files.folder'>, 'thread_id' | 'op' | 'drop'>
/** `size` to `changed` say which file was counted, so that the copy is of that one. */
type Found = { rel: string; dir: boolean; size: number; dev: bigint; ino: bigint; changed: bigint }
type Walk = { found: Found[]; files: number; bytes: number; leftOut: number }
type Kept = Pick<Found, 'rel' | 'dir' | 'size'>
type Counted = { drop: string; thread: string; list: string; at: number }

const readP = promisify(read)
const writeP = promisify(write)
const CHUNK = 1024 * 1024
/** Entries looked at in all, left out or not: past this the folder is too big whatever it holds. */
const LOOKED_MAX = 20_000
/** A copy gives up before the app stops waiting, so the owner is never told "too long" about a folder that then appears. */
const WORK_MS = { count: FILES_FOLDER_COUNT_MS - 15_000, copy: FILES_FOLDER_ANSWER_MS - 60_000 }
/** How long a card may wait for the yes. */
const ASKED_MS = 60 * 60_000
/** A copy that was never finished is taken away once it is this old. No bridge works on one that long (WORK_MS), the one before this one included. */
const LEFT_BEHIND_MS = 60 * 60_000
/** A running app takes the request within this; one that is still there then has no reader. */
const TAKE_MS = 10_000
/** The app's deadline is this much before the bridge's own, so what it finished is read before the bridge gives up. */
const APP_AHEAD_MS = 5_000
/** No sign of the child for this long: it is stuck, or gone. */
const STILL_MS = 20_000
/** How often the child gives a sign: that a count got on, or that a copy is still being made (one file may take long to come from iCloud). */
const BEAT_MS = 1_000
const POLL_MS = 100
/** The result lists every file and folder of the copy. */
const RESULT_MAX = 16 * 1024 * 1024
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\uFFFD]/
/** Notes the Finder keeps in a folder, its own icon included: never copied, and not worth a word to the owner. */
const FINDER = new Set(['.ds_store', '.localized', 'icon\r'])
const KEYS = /^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p12|pfx|kdbx|keychain|keychain-db)$/
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/
/** A staging folder, an answer or a sign of life, also half written. */
const OURS = /^\.?[0-9A-HJKMNP-TV-Z]{26}/
const code = (e: unknown) => (e as { code?: string } | null)?.code
const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`)
const forms = (name: string) => [name, name.toLowerCase(), foldName(name)]

/** The sentence for the owner; an error that is none keeps as the cause of one. */
const inWords = (e: unknown) =>
  e instanceof ReadError ? e : new ReadError('internal', code(e) === 'ENOSPC' ? W.diskFull : W.failed, { cause: e })
/** A cause for bridge.log, whose tail can reach a page (bug.context): fixed words or an error's code, no text. */
const causeCode = (c: unknown) => {
  if (c === undefined || typeof c === 'string') return c
  const e = c as NodeJS.ErrnoException
  return e.code ? `${e.syscall ?? ''} ${e.code}`.trim() : e.name
}

/** A name that stays out wherever it is: hidden, an instruction file, a key, or one the copy could not keep. */
const staysOut = (name: string) =>
  CONTROL.test(name) ||
  forms(name).some((n) => filesNameHidden(n) || FILES_PUT_REFUSED_NAMES.includes(n) || KEYS.test(n))

/** "Recipes", "Recipes (2)", ... A folder has no extension: "Trip v1.2" becomes "Trip v1.2 (2)". */
const nth = (name: string, n: number) => (n === 1 ? name : `${name} (${n})`)

export class FolderDropService {
  readonly available = true
  private busy = false
  private stopped = false
  /** The folders a card is asking about, newest last. */
  private counted: Counted[] = []

  constructor(private readonly d: FolderDropDeps) {
    void this.clearLeftBehind()
  }

  /** The bridge ends: a copy under way gives up before it is moved in. */
  stop(): void {
    this.stopped = true
  }

  async run(f: Ask): Promise<FilesFolderResultBody> {
    if (this.busy) throw new ReadError('internal', W.busy)
    this.busy = true
    try {
      return await this.work(f)
    } catch (e) {
      const said = inWords(e)
      this.d.log?.warn('folder drop failed', { op: f.op, said: said.message, cause: causeCode(said.cause) })
      throw said
    } finally {
      this.busy = false
    }
  }

  /** The drop the request is about. A copy needs a count for this very thread; an id that another thread counted is refused. */
  private asked(f: Ask, now: number): Counted {
    this.counted = this.counted.filter((c) => now - c.at < ASKED_MS)
    const had = this.counted.find((c) => c.drop === f.drop)
    if (had ? had.thread !== f.thread_id : f.op !== 'count') throw new ReadError('bad_frame', W.again)
    return had ?? { drop: f.drop, thread: f.thread_id, list: '', at: now }
  }

  /** Only what is ours by its name and too old to be anyone's work: the bridge before this one may still be copying. */
  private async clearLeftBehind(): Promise<void> {
    for (const n of await fsp.readdir(this.d.staging).catch(() => [])) {
      const at = join(this.d.staging, n)
      const st = OURS.test(n) ? await fsp.lstat(at).catch(() => null) : null
      if (st && Date.now() - st.mtimeMs > LEFT_BEHIND_MS)
        await fsp.rm(at, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async work(f: Ask): Promise<FilesFolderResultBody> {
    const now = this.d.now ?? Date.now
    const until = now() + WORK_MS[f.op]
    const inTime = () => {
      if (this.stopped) throw new ReadError('internal', W.failed, { cause: 'the bridge is ending' })
      if (now() > until) throw new ReadError('internal', W.slow)
    }
    // a copy that a child of the app finished after its bridge gave up; too old to be one still being made
    await this.clearLeftBehind()
    const target = await this.d.fencedDir(f.thread_id, '')
    const ask = this.asked(f, now())
    await fsp.mkdir(this.d.staging, { recursive: true, mode: 0o700 })
    // said before 500 MB are copied for nothing
    if (f.op === 'copy') await this.oneDisk(target.dir)
    const got = await this.askApp(f, ask, until, inTime)
    const stage = got.stage && join(this.d.staging, got.stage)
    try {
      if (this.d.refuses(got.real) || got.found.some((x) => this.d.refuses(join(got.real, x.rel))))
        throw new ReadError('bad_frame', W.refused, { cause: 'a refused place in the answer' })
      const name = fits(got.real, target)
      // a copy that is made already takes its room
      await this.room(target.dir, stage ? 0 : got.bytes)
      const body = {
        thread_id: f.thread_id,
        place: placeOf(got.real),
        files: got.files,
        bytes: got.bytes,
        left_out: got.leftOut,
      }
      this.counted = this.counted.filter((c) => c.drop !== f.drop)
      if (f.op === 'count' || got.list !== ask.list) {
        this.counted = [...this.counted.slice(-7), { ...ask, list: got.list, at: now() }]
        return { ...body, op: 'count', name }
      }
      if (!stage) throw new ReadError('internal', W.failed, { cause: 'no copy in the answer' })
      const made = join(stage, 'copy')
      await checkCopy(made, got, inTime)
      // the thread's folder moved while the copy was made: the owner chose the first one, so nothing goes into the new one
      const still = await this.d.fencedDir(f.thread_id, '')
      if (still.dir !== target.dir) throw new ReadError('internal', W.changed, { cause: "the thread's folder moved" })
      inTime()
      return { ...body, op: 'copy', name: moveIn(made, still, name) }
    } finally {
      if (stage) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {})
    }
  }

  private async room(dir: string, bytes: number): Promise<void> {
    const free = await (this.d.freeBytes ?? freeBytes)(dir)
    if (free - bytes < FILES_FOLDER_KEEP_FREE_BYTES) throw new ReadError('internal', W.diskFull)
  }

  /** A move in one step works on one disk only. */
  private async oneDisk(dir: string): Promise<void> {
    if ((await fsp.stat(this.d.staging)).dev !== (await fsp.stat(dir)).dev) throw new ReadError('internal', W.otherDisk)
  }

  /** Nobody waits for this answer any more: the child is told to end, and a copy it finished at this very moment goes. */
  private async letGo(id: string): Promise<void> {
    const answer = folderDropAnswer(this.d.staging, id)
    try {
      unlinkSync(this.d.request)
      return // nobody took the question
    } catch {
      // taken
    }
    try {
      if (!existsSync(answer)) writeFileSync(folderDropStop(this.d.staging, id), '', { mode: 0o600 })
      const late = readAnswer(answer, id)
      if (late?.stage) await fsp.rm(join(this.d.staging, late.stage), { recursive: true, force: true })
    } catch {
      // a refusal, or it goes with what is left behind
    }
  }

  /** Writes the question and waits for the app's answer. Nobody takes it, or no step for a while: the folder can't be read. */
  private async askApp(f: Ask, ask: Counted, until: number, inTime: () => void): Promise<Got> {
    const id = newUlid()
    const { request, staging } = this.d
    const [answer, busy] = [folderDropAnswer(staging, id), folderDropBusy(staging, id)]
    try {
      const list = f.op === 'copy' ? ask.list : undefined
      // this bridge's own Claude folder: the child may not learn it (an app opened from the Finder has no login shell's settings)
      const claude_dir = process.env.CLAUDE_CONFIG_DIR || undefined
      const until_ms = until - APP_AHEAD_MS
      writeJsonAtomic(request, { v: 1, id, drop: f.drop, op: f.op, list, claude_dir, until_ms })
      let [seen, since] = ['', Date.now()]
      for (;;) {
        inTime()
        const got = readAnswer(answer, id)
        if (got) return got
        const waits = existsSync(request)
        const beat = waits ? '' : readSmallFile(busy, 64)
        const step = beat === '' ? '' : `taken ${beat.kind === 'data' ? beat.text : ''}`
        if (step !== seen) [seen, since] = [step, Date.now()]
        const most = waits ? (this.d.takeMs ?? TAKE_MS) : (this.d.stillMs ?? STILL_MS)
        if (Date.now() - since > most) {
          const cause = waits ? 'the app did not take the question' : 'no sign from the child'
          throw new ReadError('internal', W.noAccess, { cause })
        }
        await sleep(POLL_MS)
      }
    } catch (e) {
      await this.letGo(id)
      throw e
    } finally {
      for (const path of [request, answer, busy]) {
        try {
          rmSync(path, { force: true })
        } catch {
          // goes with what is left behind
        }
      }
    }
  }
}

/** The name the copy would get. Throws for a name that isn't taken, and for a folder that overlaps the thread's. */
function fits(real: string, target: { dir: string; allows(name: string): boolean }): string {
  const name = folderName(real)
  if (!target.allows(name)) throw new ReadError('bad_frame', W.badName)
  const [from, to] = [foldPath(real), foldPath(target.dir)]
  if (within(from, to)) throw new ReadError('bad_frame', W.inside)
  if (within(to, from)) throw new ReadError('bad_frame', W.holds)
  return name
}

function folderName(real: string): string {
  const name = plainUploadName(basename(real))
  if (!name || staysOut(name)) throw new ReadError('bad_frame', W.badName)
  return name
}

/** Copies what was counted into a new folder `made`. */
async function copyAll(src: DropSource, made: string, w: Walk, inTime: () => void): Promise<void> {
  await fsp.mkdir(made)
  for (const x of w.found) {
    inTime()
    if (x.dir) await fsp.mkdir(join(made, x.rel))
    else await copyFile(join(src.real, x.rel), join(made, x.rel), x, inTime)
  }
}

/**
 * The app's child (`talos-app folder-drop`): counts the folder, or copies it, with the app's right to it. A copy stays in the staging
 * folder for the bridge. A refusal is an answer too; this throws only when no answer can be written.
 */
export async function folderDropForApp(
  ask: AppAsk,
  d: Pick<FolderDropDeps, 'staging' | 'freeBytes' | 'now'> & {
    /** The dropped folder as the disk spells it, and which paths in it are refused (FilesService.droppedFolder). */
    source(path: string, fileId: string): Promise<DropSource>
  },
): Promise<void> {
  if (!ULID.test(ask.id)) throw new Error('not a request id')
  const now = d.now ?? Date.now
  const [answer, busy] = [folderDropAnswer(d.staging, ask.id), folderDropBusy(d.staging, ask.id)]
  const stop = folderDropStop(d.staging, ask.id)
  let [steps, told, looked] = [0, 0, 0]
  const inTime = () => {
    steps++
    if (Date.now() - looked >= BEAT_MS) {
      looked = Date.now()
      if (existsSync(stop)) throw new ReadError('internal', W.failed)
    }
    if (now() > ask.until_ms) throw new ReadError('internal', W.slow)
  }
  await fsp.mkdir(d.staging, { recursive: true, mode: 0o700 })
  const beat = setInterval(() => {
    if (steps === told && ask.op === 'count') return
    told = steps
    try {
      writeFileSync(busy, `${steps} ${Date.now()}`, { mode: 0o600 })
    } catch {
      // the answer still comes; without a sign the bridge gives up sooner
    }
  }, BEAT_MS)
  let stage: string | undefined
  try {
    try {
      inTime()
      const src = await d.source(ask.path, ask.file_id)
      folderName(src.real)
      const w = await walk(src, inTime)
      if (w.files === 0) throw new ReadError('bad_frame', W.empty)
      const list = listOf(w)
      let id: string | undefined
      if (ask.op === 'copy' && list === ask.list) {
        const free = await (d.freeBytes ?? freeBytes)(d.staging)
        if (free - w.bytes < FILES_FOLDER_KEEP_FREE_BYTES) throw new ReadError('internal', W.diskFull)
        id = newUlid()
        stage = join(d.staging, id)
        await fsp.mkdir(stage, { mode: 0o700 })
        await copyAll(src, join(stage, 'copy'), w, inTime)
      }
      const { files, bytes, leftOut } = w
      const got: Got = { real: src.real, found: w.found.map(kept), files, bytes, leftOut, list, stage: id }
      writeJsonAtomic(answer, { v: 1, id: ask.id, ok: true, ...got })
    } catch (e) {
      if (stage) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {})
      const said = inWords(e)
      // an agent's session can read the Mac app's log: fixed words or an error's code, never a name from the folder
      const why = causeCode(said.cause)
      process.stderr.write(`folder drop ${ask.op}: ${said.message}${why ? ` (${why})` : ''}\n`)
      writeJsonAtomic(answer, { v: 1, id: ask.id, ok: false, code: said.code, message: said.message })
    }
  } catch (e) {
    if (stage) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {})
    throw e
  } finally {
    clearInterval(beat)
    rmSync(busy, { force: true })
    if (existsSync(stop)) {
      if (stage) await fsp.rm(stage, { recursive: true, force: true }).catch(() => {})
      for (const path of [answer, stop]) rmSync(path, { force: true })
    }
  }
}

const kept = (x: Kept): Kept => ({ rel: x.rel, dir: x.dir, size: x.size })

/**
 * The bridge's own look at the finished copy, before it is moved: the same walk with the same rules and limits, so a link, a hidden or
 * instruction file, a key, or a file more or less than the answer lists ends it, whoever put it there.
 */
async function checkCopy(made: string, got: Got, inTime: () => void): Promise<void> {
  const nothing = () => false
  const real = await fsp.realpath(made) // files are opened with no link in their path, and the Talos home may be reached through one
  const w = await walk({ real, refuses: nothing, under: async () => nothing }, inTime, true)
  const plain = (l: Kept[]) => JSON.stringify(l.map(kept))
  if (plain(w.found) !== plain(got.found) || w.leftOut > 0 || w.files !== got.files || w.bytes !== got.bytes)
    throw new ReadError('internal', W.failed, { cause: 'the copy differs from the counted list' })
}

/** The app's answer to this request; null while there is none. A refusal is thrown in our own words only, never the file's text. */
function readAnswer(path: string, id: string): Got | null {
  const no = new ReadError('internal', W.noAccess, { cause: 'an answer with no reason that can be shown' })
  const r = readSmallFile(path, RESULT_MAX)
  if (r.kind === 'absent') return null
  if (r.kind !== 'data') throw no
  let o: Record<string, unknown>
  try {
    o = JSON.parse(r.text) as Record<string, unknown>
  } catch {
    throw no
  }
  if (o?.id !== id) throw no
  if (o.ok !== true) {
    // the app no longer knows this drop (it was restarted, or the drop is too old): drop it again
    if (o.why === 'unknown_drop') throw new ReadError('bad_frame', W.again)
    if (o.why === 'slow') throw new ReadError('internal', W.slow)
    const message = Object.values(W).find((w) => w === o.message)
    if (!message) throw no
    const kind = o.code === 'bad_frame' || o.code === 'too_large' ? o.code : 'internal'
    throw new ReadError(kind, message)
  }
  const n = (x: unknown, max: number) => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= max
  const listed = (x: Kept) =>
    typeof x?.rel === 'string' &&
    !x.rel.split('/').some((part) => part === '' || part === '.' || part === '..') &&
    typeof x.dir === 'boolean' &&
    n(x.size, FILES_FOLDER_MAX_BYTES)
  const got = o as unknown as Got
  if (
    typeof got.real !== 'string' ||
    !got.real.startsWith('/') ||
    typeof got.list !== 'string' ||
    !n(got.files, FILES_FOLDER_MAX_FILES) ||
    !n(got.bytes, FILES_FOLDER_MAX_BYTES) ||
    !n(got.leftOut, LOOKED_MAX) ||
    !Array.isArray(got.found) ||
    !got.found.every(listed) ||
    (got.stage !== undefined && !ULID.test(got.stage))
  )
    throw no
  return got
}

/** Where a folder is, in the words the Finder uses: the folders above it, from the home folder on. */
function placeOf(real: string): string {
  let home = homedir()
  try {
    home = realpathSync(home)
  } catch {
    // as written then
  }
  const up = dirname(real)
  if (up === '/') return 'the top folder of your disk'
  return (within(up, home) ? up.slice(home.length) : up).split('/').filter(Boolean).join(' › ').slice(-1024)
}

/** One short name for exactly what was counted: every file with its size, place on the disk and last change, and how much stays out. */
const listOf = (w: Walk) =>
  createHash('sha256')
    .update(
      JSON.stringify([w.leftOut, w.found.map((x) => (x.dir ? [x.rel] : [x.rel, x.size, `${x.ino}`, `${x.changed}`]))]),
    )
    .digest('hex')

/** Everything of the folder that may be copied, folders before what is in them. Throws past a limit; a folder it can't read is an error, never a silent gap. */
async function walk(src: DropSource, inTime: () => void, isCopy = false): Promise<Walk> {
  const root = src.real
  const found: Found[] = []
  const leads: string[] = []
  let [looked, leftOut, files, bytes] = [0, 0, 0, 0]
  const look = (path: string) =>
    fsp.lstat(path, { bigint: true }).catch((e: unknown) => {
      throw unreadable(e)
    })
  const into = async (rel: string, depth: number, links: bigint): Promise<void> => {
    inTime()
    // one sentence for every limit, so the cause says which numbers passed one
    const tooBig = () => {
      const cause = `depth ${depth}, links ${links}, entries ${looked}, files ${files}, bytes ${bytes}`
      return new ReadError('too_large', W.tooBig, { cause })
    }
    // a Mac's disk counts a folder's entries as its links, so a folder with a million of them is refused before it is listed
    if (depth > FILES_FOLDER_MAX_DEPTH || links > LOOKED_MAX + 2) throw tooBig()
    const entries: Dirent[] = await fsp.readdir(join(root, rel), { withFileTypes: true }).catch((e: unknown) => {
      throw unreadable(e)
    })
    looked += entries.length
    if (looked > LOOKED_MAX) throw tooBig()
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      inTime()
      const plain = foldName(e.name)
      if (FINDER.has(plain)) {
        if (isCopy) leftOut++ // the child copies none
        continue
      }
      if (plain === LEAD_MARKER) leads.push(join(root, rel))
      const at = rel ? `${rel}/${e.name}` : e.name
      const path = join(root, at)
      if (staysOut(e.name) || src.refuses(path)) {
        leftOut++
        continue
      }
      const st = await look(path)
      const dir = st.isDirectory()
      // a Mac's disk gives a folder a size too, by how many entries it has: no matter here
      const x = { rel: at, dir, size: dir ? 0 : Number(st.size), dev: st.dev, ino: st.ino, changed: st.mtimeNs }
      if (x.dir) {
        found.push(x)
        await into(at, depth + 1, st.nlink)
        continue
      }
      // a file the child wrote has one name on the disk
      const plainFile = st.isFile() && !(isCopy && st.nlink !== 1n)
      if (!plainFile || (plain.endsWith('.key') && !(await isKeynote(path, x)))) {
        leftOut++
        continue
      }
      found.push(x)
      files++
      bytes += x.size
      if (files > FILES_FOLDER_MAX_FILES || bytes > FILES_FOLDER_MAX_BYTES) throw tooBig()
    }
  }
  await into('', 1, (await look(root)).nlink)
  if (leads.length === 0) return { found, files, bytes, leftOut }
  // a marker may protect a place beside or above its own folder, so what it takes out is known only now
  const lead = await src.under(leads)
  if (lead(root)) throw new ReadError('bad_frame', W.refused, { cause: 'protected by a lead marker' })
  const out = (rel: string) => lead(join(root, rel))
  const kept = found.filter((x) => !out(x.rel))
  const plainFiles = kept.filter((x) => !x.dir)
  return {
    found: kept,
    files: plainFiles.length,
    bytes: plainFiles.reduce((n, x) => n + x.size, 0),
    // a folder that stays out counts as one
    leftOut: leftOut + found.filter((x) => out(x.rel) && !(x.rel.includes('/') && out(dirname(x.rel)))).length,
  }
}

/** The Mac refuses a read: macOS's own privacy answer is EPERM, a file's ordinary permissions are EACCES. */
export const folderNoAccess = (e: unknown): string | undefined =>
  code(e) === 'EPERM' || code(e) === 'EACCES' ? W.noAccess : undefined

const unreadable = (e: unknown) => {
  const no = folderNoAccess(e)
  return no ? new ReadError('bad_frame', no, { cause: e }) : new ReadError('internal', W.changed, { cause: e })
}

/** The very file that was counted, open for reading: no link in its path, and not another one put there since. */
function openPlain(path: string, x: Found): number {
  let got: { fd: number; seen: BigIntStats }
  try {
    got = openLooked(path, () => openResolvedNoFollow(path, constants.O_NONBLOCK))
  } catch (e) {
    throw unreadable(e)
  }
  if (same(got.seen, x)) return got.fd
  closeSync(got.fd)
  throw new ReadError('internal', W.changed, { cause: 'not the counted file' })
}

const same = (st: BigIntStats, x: Found) =>
  st.isFile() && st.dev === x.dev && st.ino === x.ino && st.size === BigInt(x.size) && st.mtimeNs === x.changed

/** `.key` is a private key, and also a Keynote presentation: that one is a ZIP, so it begins with "PK". */
async function isKeynote(path: string, x: Found): Promise<boolean> {
  const fd = openPlain(path, x)
  try {
    const { buffer, bytesRead } = await readP(fd, Buffer.alloc(4), 0, 4, 0)
    return bytesRead === 4 && buffer.readUInt32BE(0) === 0x504b0304
  } finally {
    closeSync(fd)
  }
}

/** Copies one counted file into the staging folder. One that changes while it is read is no longer what was counted. */
async function copyFile(from: string, to: string, x: Found, inTime: () => void): Promise<void> {
  const fd = openPlain(from, x)
  try {
    const st = fstatSync(fd)
    const out = await fsp.open(to, 'wx', 0o644)
    try {
      const buf = Buffer.allocUnsafe(CHUNK)
      let at = 0
      while (at <= x.size) {
        inTime()
        const { bytesRead } = await readP(fd, buf, 0, CHUNK, at)
        if (bytesRead === 0) break
        for (let off = 0; off < bytesRead; )
          off += (await writeP(out.fd, buf, off, bytesRead - off, at + off)).bytesWritten
        at += bytesRead
      }
      if (at !== x.size || !same(fstatSync(fd, { bigint: true }), x))
        throw new ReadError('internal', W.changed, { cause: 'changed while it was copied' })
      await out.utimes(st.atime, st.mtime)
    } finally {
      await out.close()
    }
  } finally {
    closeSync(fd)
  }
}

/** Moves the finished copy to the first free name. The name is claimed by creating an empty folder; a rename replaces only an empty one. */
function moveIn(made: string, target: { dir: string; allows(name: string): boolean }, name: string): string {
  for (let n = 1; n <= FILES_PUT_CLASH_MAX; n++) {
    const candidate = nth(name, n)
    if (Buffer.byteLength(candidate) > FILES_NAME_MAX || !target.allows(candidate))
      throw new ReadError('bad_frame', W.badName)
    const path = join(target.dir, candidate)
    try {
      mkdirSync(path)
    } catch (e) {
      if (code(e) === 'EEXIST') continue
      throw e
    }
    try {
      renameSync(made, path)
    } catch (e) {
      try {
        rmdirSync(path) // removes an empty folder only
      } catch {
        // something was put in it meanwhile: it stays
      }
      throw e
    }
    return candidate
  }
  throw new ReadError('bad_frame', W.clash)
}

async function freeBytes(path: string): Promise<number> {
  const s = await fsp.statfs(path)
  return s.bavail * s.bsize
}

/** The staging folder under the Talos home. */
export const folderDropStaging = (talosHome: string) => join(talosHome, 'folder-drops')
/** The bridge's question to the Mac app (FolderDropHelper.swift uses the same names). */
export const folderDropRequest = (talosHome: string) => join(talosHome, 'folder-drop-request.json')
const folderDropAnswer = (staging: string, id: string) => join(staging, `${id}.json`)
const folderDropBusy = (staging: string, id: string) => join(staging, `${id}.busy`)
/** The bridge no longer waits: the child ends and leaves nothing. */
const folderDropStop = (staging: string, id: string) => join(staging, `${id}.stop`)
