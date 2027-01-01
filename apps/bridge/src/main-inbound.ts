import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { EXTERNAL_START, neutralizeControlTags, WakeId } from '@talos-app/protocol'
import { agentLockPath, lockHeld } from './app-managed.ts'
import { callMainSession } from './call-note.ts'
import { type BridgeContext, postSystemNotice } from './context.ts'
import { writeFileAtomic } from './fsutil.ts'
import { redelivered } from './main-resend.ts'
import { MAIN_SWITCH_TOLD_FILE, mainSwitchState, raiseMainWake } from './main-wake.ts'
import { type Notification, wakeMessageId } from './notify.ts'
import { notePeerTaint } from './peer/taint.ts'
import { owesAnswer } from './reply-debt.ts'
import { askIfArrived, ownerDecides, settled } from './router/handover-retry.ts'
import { readSmallFile } from './small-file.ts'
import { applyDurableSync } from './sqlite-sync.ts'
import { BridgeStopping } from './stopping.ts'
import { isMacAppHome } from './supervisor/mac-main.ts'

// The router has already decided these belong to Main, including handovers from a worker.
const prepared = new WeakSet<Database>()
function prepare(db: Database, now = Date.now()) {
  if (prepared.has(db)) return
  db.transaction(() => {
    db.run(
      'CREATE TABLE IF NOT EXISTS main_inbound (id INTEGER PRIMARY KEY AUTOINCREMENT, message_key TEXT UNIQUE, notification TEXT NOT NULL)',
    )
    const fields = db.query<{ name: string }, []>('PRAGMA table_info(main_inbound)').all()
    if (!fields.some((f) => f.name === 'owner_at')) {
      db.run('ALTER TABLE main_inbound ADD COLUMN owner_at INTEGER')
      // Older rows have no delivery time. Start their quiet window when the bridge first sees them.
      db.query(
        "UPDATE main_inbound SET owner_at=? WHERE CASE WHEN json_valid(notification) THEN json_extract(notification,'$.meta.trust') END='owner'",
      ).run(now)
    }
    // Unlike owner_at, arrival covers every message. Redelivery keeps the original time.
    if (!fields.some((f) => f.name === 'arrived_at')) db.run('ALTER TABLE main_inbound ADD COLUMN arrived_at INTEGER')
    if (!fields.some((f) => f.name === 'batch_id')) db.run('ALTER TABLE main_inbound ADD COLUMN batch_id TEXT')
    if (!fields.some((f) => f.name === 'was_claimed')) db.run('ALTER TABLE main_inbound ADD COLUMN was_claimed INTEGER')
    // which SDK session a row was handed to; null when it was none, or unknown
    if (!fields.some((f) => f.name === 'handed_to')) db.run('ALTER TABLE main_inbound ADD COLUMN handed_to TEXT')
    // 1 once a read's result with this row was written towards Main; without it Main cannot have seen it
    if (!fields.some((f) => f.name === 'landed')) db.run('ALTER TABLE main_inbound ADD COLUMN landed INTEGER')
    // batch ids of later rows that an answer confirmed: they still name everything up to here
    if (!fields.some((f) => f.name === 'also')) db.run('ALTER TABLE main_inbound ADD COLUMN also TEXT')
    // the uuid of the turn a row was put into by the supervisor (claimFirst), until it is known whether that turn's message arrived
    if (!fields.some((f) => f.name === 'direct')) db.run('ALTER TABLE main_inbound ADD COLUMN direct TEXT')
    // when Main surely got the row: tells what a turn that is stopped had read (settleStopped)
    if (!fields.some((f) => f.name === 'read_at')) db.run('ALTER TABLE main_inbound ADD COLUMN read_at INTEGER')
    // 1 once a turn that had read the row ended by itself, with nothing of it still running (markEnded)
    if (!fields.some((f) => f.name === 'ended')) db.run('ALTER TABLE main_inbound ADD COLUMN ended INTEGER')
    db.run('CREATE INDEX IF NOT EXISTS main_inbound_owner_at ON main_inbound(owner_at) WHERE owner_at IS NOT NULL')
  }).immediate()
  prepared.add(db)
}

/** Only owner deliveries count. Redelivery keeps the first time and acknowledging delivery deletes it with the message. */
export class MainQueueAge {
  private db?: Database
  constructor(private readonly home: string) {}
  private connection() {
    this.db ??= new Database(join(this.home, 'history.sqlite'), { readonly: true })
    return this.db
  }
  hasUnread(): boolean {
    try {
      return hasUnreadMain(this.connection())
    } catch {
      return false // a new bridge may not have created its inbox yet
    }
  }
  /** Surely nothing in the inbox, neither to read nor to confirm: one that cannot be read does not count as empty. */
  isEmpty(): boolean {
    try {
      return !hasUnreadMain(this.connection())
    } catch {
      return false
    }
  }
  /** Is there a message no `read_inbound` has handed out yet? One that was handed out and not acknowledged does not count. */
  hasUnclaimed(): boolean {
    try {
      return !!this.connection().query('SELECT 1 FROM main_inbound WHERE batch_id IS NULL LIMIT 1').get()
    } catch {
      return false
    }
  }
  /** Is there a message Main has not seen: never handed out, or lost on the way to it? */
  hasUnseen(): boolean {
    try {
      const unseen = 'SELECT 1 FROM main_inbound WHERE batch_id IS NULL OR landed IS NULL LIMIT 1'
      return !!this.connection().query(unseen).get()
    } catch {
      return this.hasUnread()
    }
  }
  oldest(): number | undefined {
    try {
      return this.connection()
        .query<{ owner_at: number }, []>(
          'SELECT owner_at FROM main_inbound WHERE owner_at IS NOT NULL ORDER BY owner_at LIMIT 1',
        )
        .get()?.owner_at
    } catch {
      return undefined
    }
  }
  /** Has the owner written (or tapped) since then? A scheduled run is not that. An inbox that cannot be read counts as yes. */
  ownerSince(ms: number): boolean {
    try {
      return !!this.connection()
        .query(
          "SELECT 1 FROM main_inbound WHERE owner_at > ? AND json_extract(notification,'$.meta.kind') IS NOT 'schedule_run' LIMIT 1",
        )
        .get(ms)
    } catch {
      return true
    }
  }
  close() {
    this.db?.close()
  }
}
function hasUnreadMain(db: Database) {
  return !!db.query('SELECT 1 FROM main_inbound LIMIT 1').get()
}
export function wakeUnreadMain(db: Database, home: string, now = Date.now()) {
  prepare(db, now)
  if (hasUnreadMain(db)) raiseMainWake(home)
}
export function queueMainInbound(db: Database, home: string, n: Notification, now = Date.now()) {
  prepare(db, now)
  db.transaction(() => {
    const key = n.meta.message_id ? JSON.stringify([n.meta.thread_id, n.meta.kind, n.meta.message_id]) : null
    db.query(
      'INSERT INTO main_inbound(message_key,notification,owner_at,arrived_at) VALUES (?,?,?,?) ON CONFLICT(message_key) DO UPDATE SET notification=excluded.notification WHERE batch_id IS NULL',
    ).run(key, JSON.stringify(n), n.meta.trust === 'owner' ? now : null, now)
    raiseMainWake(home)
  }).immediate()
}
/** The owner's rows that a session may have had and no read may hand out: the owner is asked, and until then they stay. */
function held(db: Database) {
  return db
    .query<{ id: number; notification: string }, []>(
      'SELECT id,notification FROM main_inbound WHERE batch_id IS NULL AND was_claimed IS NOT NULL ORDER BY id',
    )
    .all()
    .flatMap((r) => {
      const n = decodeNotification(r.notification)
      return n && ownerDecides(n) ? [{ id: r.id, n }] : []
    })
}
/** `session` names the Main session that reads (it outlives the bridge, not a restart of Main); without it nothing is held for that. */
export function claimMainInbound(db: Database, acknowledged?: string, session?: string) {
  prepare(db)
  return db
    .transaction(() => {
      // Each token names the last row in a read. An older response may be acknowledged after a newer one.
      if (acknowledged)
        db.query(
          `DELETE FROM main_inbound WHERE batch_id IS NOT NULL AND id <=
           (SELECT MAX(id) FROM main_inbound WHERE batch_id=?1 OR instr(' '||also||' ', ' '||?1||' '))`,
        ).run(acknowledged)
      // After the acknowledgement: a resumed conversation can still confirm what it was handed before the restart.
      const earlier = session
        ? db
            .query<{ id: number; notification: string }, [string]>(
              'SELECT id,notification FROM main_inbound WHERE batch_id IS NOT NULL AND handed_to<>?',
            )
            .all(session)
        : []
      for (const row of earlier) {
        const n = decodeNotification(row.notification)
        if (n && ownerDecides(n))
          db.query('UPDATE main_inbound SET batch_id=NULL, was_claimed=1 WHERE id=?').run(row.id)
      }
      db.query(
        'UPDATE main_inbound SET batch_id=?, handed_to=?, landed=NULL, also=NULL, ended=NULL WHERE batch_id IS NULL AND id NOT IN (SELECT value FROM json_each(?))',
      ).run(randomUUID(), session ?? null, JSON.stringify(held(db).map((r) => r.id)))
      // a row from before this column, handed out again just now: from here it is this session's
      if (session)
        db.query('UPDATE main_inbound SET handed_to=? WHERE handed_to IS NULL AND batch_id IS NOT NULL').run(session)
      const rows = db
        .query<{ id: number; notification: string; batch_id: string }, []>(
          'SELECT id,notification,batch_id FROM main_inbound WHERE batch_id IS NOT NULL ORDER BY id',
        )
        .all()
      const messages = rows.map((row) => ({
        ...(JSON.parse(row.notification) as Notification),
        delivery_id: String(row.id),
      }))
      return { messages, batch_id: rows.at(-1)?.batch_id }
    })
    .immediate()
}

/** More than this (a long paste) is read by the session itself. */
export const FIRST_REQUEST_MAX_CHARS = 20_000
/** The owner's own words or files and nothing of anybody else's in them: no shared page, no quote of a message the owner did not write. */
export function onlyOwnersWords({ content, meta }: Notification): boolean {
  const quoted = meta.reply_quote !== undefined && meta.reply_author !== 'owner'
  return owesAnswer(meta) && !quoted && !meta.share_source && !meta.redelivered && !content.includes(EXTERNAL_START)
}

/** Only wake-me/service.ts's own Main timer. Other wake kinds and mixed batches still go through a read. */
function mainTimer({ meta }: Notification): boolean {
  return (
    meta.kind === 'wake' &&
    meta.trust === 'agent' &&
    meta.wake_for === 'main' &&
    !!meta.wake_id &&
    WakeId.safeParse(meta.wake_id).success &&
    meta.message_id === wakeMessageId(meta.wake_id) &&
    !meta.redelivered
  )
}
/**
 * The supervisor starts the turn `uuid` with what waits: everything is handed out as by a read of `session`, or nothing at all. Nothing,
 * unless it is the owner's own words or one timer, never handed out before and short enough. No messages: nothing waits, so no turn is
 * needed. What the owner is asked about does not wait for Main, nor does what a turn that ended by itself had read: that one comes along
 * with the next read until it is confirmed.
 * The rows keep the uuid until it is known that they arrived (`settleFirst`), and count as seen only once the message went in
 * (`firstWentIn`): a read that ends too late to start a turn must not let another turn's post confirm them.
 */
export function claimFirst(db: Database, uuid: string, session: string) {
  prepare(db)
  return db
    .transaction(() => {
      const asked = new Set(held(db).map((r) => r.id))
      const rows = db
        .query<{ id: number; notification: string; claimed: number; over: number }, []>(
          `SELECT id,notification,(batch_id IS NOT NULL OR was_claimed IS NOT NULL) AS claimed,
           (batch_id IS NOT NULL AND ended IS NOT NULL) AS over FROM main_inbound ORDER BY id`,
        )
        .all()
        .filter((r) => !asked.has(r.id))
      let chars = 0
      const messages: Array<Notification & { delivery_id: string }> = []
      if (rows.every((r) => r.over)) return { messages }
      for (const row of rows) {
        const n = row.claimed ? undefined : decodeNotification(row.notification)
        chars += row.notification.length
        if (!n || chars > FIRST_REQUEST_MAX_CHARS) return undefined
        if (!onlyOwnersWords(n) && !(rows.length === 1 && mainTimer(n))) return undefined
        messages.push({ ...n, delivery_id: String(row.id) })
      }
      db.query(
        `UPDATE main_inbound SET batch_id=?1, handed_to=?2, landed=NULL, also=NULL, direct=?1
         WHERE id IN (SELECT value FROM json_each(?3))`,
      ).run(uuid, session, JSON.stringify(rows.map((r) => r.id)))
      return { messages, batch_id: uuid }
    })
    .immediate()
}
/** The supervisor's own connection to the inbox. */
function openInbox(file: string): Database {
  const db = new Database(file, { readwrite: true })
  db.exec('PRAGMA busy_timeout = 5000')
  applyDurableSync(db)
  return db
}
/** Main has these rows. A post can confirm owner messages (`handedIn`), a timer still needs ack_batch. */
export function firstWentIn(home: string, uuid: string): void {
  const db = openInbox(join(home, 'history.sqlite'))
  try {
    db.query('UPDATE main_inbound SET landed=1, read_at=? WHERE direct=?').run(Date.now(), uuid)
  } finally {
    db.close()
  }
}
/** Main's turn that began at `since` ended by itself and nothing it started still runs: no later start is needed for what it had read. */
export function markEnded(home: string, since: number): void {
  if (newestInbound(home) === 0) return
  const db = openInbox(join(home, 'history.sqlite'))
  try {
    prepare(db)
    db.query(
      'UPDATE main_inbound SET ended=1 WHERE batch_id IS NOT NULL AND landed=1 AND ended IS NULL AND read_at>=?',
    ).run(since)
  } finally {
    db.close()
  }
}
/** The newest row: a turn that starts now to read the inbox is there for everything up to it. 0: nothing waits, or it cannot be read. */
export function newestInbound(home: string): number {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    return db.query<{ id: number | null }, []>('SELECT MAX(id) AS id FROM main_inbound').get()?.id ?? 0
  } catch {
    return 0
  } finally {
    db?.close()
  }
}
/**
 * The owner stopped Main's turn that began at `since`: what it had read is done for good, and so are the owner's own words it was started
 * for (rows up to `upTo`) and had not read yet. No restart hands them out again or reports them as unanswered. What came later stays.
 * Throws when it cannot be written.
 */
export function settleStopped(home: string, since: number, upTo: number): number {
  const db = openInbox(join(home, 'history.sqlite'))
  try {
    prepare(db)
    return db
      .transaction(() => {
        const rows = db
          .query<{ id: number; notification: string; read: number }, [number, number]>(
            `SELECT id, notification, (landed=1 AND read_at>=?1) IS TRUE AS read FROM main_inbound
             WHERE read OR (id<=?2 AND landed IS NULL AND was_claimed IS NULL)`,
          )
          .all(since, upTo)
          .map((r) => ({ ...r, meta: decodeNotification(r.notification)?.meta }))
          .filter((r) => r.read || (r.meta && owesAnswer(r.meta)))
        const dropUnanswered = (messageId: string) =>
          db
            .query("UPDATE kv SET value=json_remove(value, ?) WHERE key='unanswered_v1' AND json_valid(value)")
            .run(`$."${messageId}"`)
        for (const { id, meta } of rows) {
          removeHanded(db, id)
          if (meta?.message_id) dropUnanswered(meta.message_id)
        }
        // what the turn had read and confirmed is no longer in the inbox, but still on record as unanswered
        if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reply_debt'").get())
          for (const { id } of db
            .query<{ id: string }, [number]>(
              "SELECT message_id AS id FROM reply_debt WHERE session='main' AND state IN ('open','nudged') AND at>=?",
            )
            .all(since))
            dropUnanswered(id)
        return rows.length
      })
      .immediate()
  } finally {
    db.close()
  }
}
/**
 * The supervisor's side of `claimFirst`: every turn that rows were put into and nobody has settled yet. `arrived` says whether the
 * conversation holds that turn's message (`wentIn`: it was put into the turn, `firstWentIn`); undefined: not known here, so its rows stay
 * as they are. If not, no session ever saw the rows: they wait again as if never handed out. Returns how many.
 */
export async function settleFirst(
  home: string,
  arrived: (uuid: string, wentIn: boolean) => boolean | undefined | Promise<boolean>,
): Promise<number> {
  const file = join(home, 'history.sqlite')
  if (!existsSync(file)) return 0 // the first start: the bridge has not made it yet
  let db: Database | undefined
  let back = 0
  try {
    db = openInbox(file)
    if (!db.query("SELECT 1 FROM pragma_table_info('main_inbound') WHERE name='direct'").get()) return 0
    const turns = db
      .query<{ direct: string; landed: number | null }, []>(
        'SELECT direct, MAX(landed) AS landed FROM main_inbound WHERE direct IS NOT NULL GROUP BY direct',
      )
      .all()
    for (const { direct, landed } of turns) {
      const there = await arrived(direct, landed === 1)
      if (there) db.query('UPDATE main_inbound SET landed=1, direct=NULL WHERE direct=?').run(direct)
      else if (there === false) back += takeBack(db, direct)
    }
    return back
  } finally {
    db?.close()
  }
}
function takeBack(db: Database, uuid: string): number {
  return db
    .transaction(() => {
      // not read after all, so no answer is owed for it yet: the next read records it anew
      if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reply_debt'").get())
        db.query(
          `DELETE FROM reply_debt WHERE session='main' AND message_id IN
           (SELECT json_extract(notification,'$.meta.message_id') FROM main_inbound WHERE direct=?)`,
        ).run(uuid)
      return db
        .query(
          'UPDATE main_inbound SET batch_id=NULL, handed_to=NULL, landed=NULL, also=NULL, direct=NULL, ended=NULL WHERE direct=?',
        )
        .run(uuid).changes
    })
    .immediate()
}

/** The read's result with these rows was written to Main. Never throws; a row that could not be marked waits for `ack_batch`. */
export function markLanded(ctx: BridgeContext, ids: readonly number[]) {
  try {
    ctx.store.db
      .query(
        'UPDATE main_inbound SET landed=1, read_at=?, direct=NULL WHERE batch_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))',
      )
      .run(ctx.clock.now(), JSON.stringify(ids))
  } catch (e) {
    ctx.log.warn('read messages not marked', { error: (e as Error).message })
  }
}
/**
 * The rows of `thread` a post made now can confirm: the owner's own words and files that this very SDK session was handed, in a result that
 * was written to it (one that got lost on the way has to come again). The reply debt settles the same ones.
 * A wake, a job, a hand-off or a card tap waits for `ack_batch`: after a crash it still has to come again, or be asked about.
 * None for a call that is not SDK Main's own (a job, the command line, a thread's session), or when the inbox cannot be read.
 */
export function handedIn(ctx: BridgeContext, thread: string): number[] {
  const session = callMainSession()
  if (!session || !ctx.env.mainSdk || ctx.worker) return []
  try {
    prepare(ctx.store.db)
    return ctx.store.db
      .query<{ id: number; notification: string }, [string]>(
        'SELECT id,notification FROM main_inbound WHERE batch_id IS NOT NULL AND landed=1 AND handed_to=? ORDER BY id',
      )
      .all(session)
      .filter((r) => {
        const meta = decodeNotification(r.notification)?.meta
        return meta?.thread_id === thread && owesAnswer(meta)
      })
      .map((r) => r.id)
  } catch (e) {
    ctx.log.warn('handed messages not read', { error: (e as Error).message })
    return []
  }
}
/** Takes a row out for good, inside the caller's transaction. */
function removeHanded(db: Database, id: number) {
  const gone = db
    .query<{ tokens: string }, [number]>(
      "DELETE FROM main_inbound WHERE id=? RETURNING COALESCE(batch_id,'')||' '||COALESCE(also,'') AS tokens",
    )
    .get(id)
    ?.tokens.trim()
  // a token names its batch by a row: the row before keeps it too, so `ack_batch` with either still confirms what is left
  if (gone)
    db.query(
      `UPDATE main_inbound SET also=COALESCE(also||' ','')||?
       WHERE id=(SELECT MAX(id) FROM main_inbound WHERE batch_id IS NOT NULL AND id<?)`,
    ).run(gone, id)
}
/** The post is out or in the outbox: these rows are done. Never throws; what could not be removed is confirmed with `ack_batch`, as before. */
export function confirmHanded(ctx: BridgeContext, ids: readonly number[]) {
  const { db } = ctx.store
  try {
    db.transaction(() => {
      const handed = db.query('SELECT 1 FROM main_inbound WHERE id=? AND batch_id IS NOT NULL')
      for (const id of ids) if (handed.get(id)) removeHanded(db, id)
    }).immediate()
  } catch (e) {
    ctx.log.warn('answered messages not confirmed', { error: (e as Error).message })
  }
}
/** Nothing is left in Main's inbox, neither to read nor to confirm. */
export function mainInboxEmpty(ctx: BridgeContext): boolean {
  try {
    return !hasUnreadMain(ctx.store.db)
  } catch {
    return false
  }
}

/** Rows a pane is being handed right now: they are on their way in, so the owner can no longer change them. */
const handing = new Set<number>()
export type WaitingRow = { id: number; notification: Notification }
/** What waits in Main's inbox and was never handed to a session, oldest first. */
export function waitingForMain(db: Database): WaitingRow[] {
  prepare(db)
  return db
    .query<{ id: number; notification: string }, []>(
      'SELECT id,notification FROM main_inbound WHERE batch_id IS NULL AND was_claimed IS NULL ORDER BY id',
    )
    .all()
    .flatMap((r) => {
      const notification = handing.has(r.id) ? undefined : decodeNotification(r.notification)
      return notification ? [{ id: r.id, notification }] : []
    })
}
/** Rewrites (or, with null, removes) a row Main has not taken. False: Main has it. One statement, so a claim lands before it or after it. */
export function changeWaitingForMain(db: Database, id: number, n: Notification | null): boolean {
  if (handing.has(id)) return false
  const open = 'id=? AND batch_id IS NULL AND was_claimed IS NULL'
  const r = n
    ? db.query(`UPDATE main_inbound SET notification=? WHERE ${open}`).run(JSON.stringify(n), id)
    : db.query(`DELETE FROM main_inbound WHERE ${open}`).run(id)
  return r.changes === 1
}

export const SWITCH_HOLD_CAP_LINE =
  'Main has waited more than 15 minutes to switch how it runs, so your messages go to it now instead of waiting. The switch is still pending.'
/** The holds whose notice is being posted right now (home + first time): a second look does not post it again. */
const telling = new Set<string>()
/** The first time of the hold the owner was last told about: a file, so a bridge restart does not tell again. */
function toldFirst(home: string): number | undefined {
  const f = readSmallFile(join(home, MAIN_SWITCH_TOLD_FILE), 32)
  return f.kind === 'data' && /^\d{1,15}$/.test(f.text.trim()) ? Number(f.text.trim()) : undefined
}

/** Is Main's inbound held for a switch? On a Mac the app's own hold counts longer while the app's agent lock stands behind it, up to
 * 15 minutes from its first time; past that it lets go and the owner is told once (a later, independent switch has its own first time). */
export function heldForSwitch(ctx: BridgeContext, mac: boolean, lock: boolean | undefined, now = Date.now()) {
  const state = mainSwitchState(ctx.paths.home, now, mac, lock, (event, fields) => ctx.log.warn(event, fields))
  const first = state.capped
  const key = `${ctx.paths.home}\0${first}`
  if (first !== undefined && toldFirst(ctx.paths.home) !== first && !telling.has(key)) {
    telling.add(key)
    // marked as told only once the line is queued: a post that failed is tried again at the next look
    postSystemNotice(ctx, SWITCH_HOLD_CAP_LINE, { throwIfUnsent: true, silent: true })
      .then(() => writeFileAtomic(join(ctx.paths.home, MAIN_SWITCH_TOLD_FILE), String(first)))
      .catch((e) => ctx.log.warn('switch hold notice not posted', { error: (e as Error).message }))
      .finally(() => telling.delete(key))
  }
  return state.pending
}
async function switchPending(ctx: BridgeContext) {
  const userHome = process.env.HOME || homedir()
  const mac = isMacAppHome(ctx.paths.home, userHome, process.platform)
  const lock = mac ? await lockHeld(agentLockPath(userHome)) : undefined
  return heldForSwitch(ctx, mac, lock)
}

export function mainEmitter(ctx: BridgeContext, channel: (n: Notification) => Promise<void>) {
  const sdk = ctx.mode === 'live' && ctx.env.mainSdk
  if (sdk) wakeUnreadMain(ctx.store.db, ctx.paths.home, ctx.clock.now())
  return async (n: Notification, replay = false) => {
    const message = { content: neutralizeControlTags(n.content), meta: n.meta }
    if (sdk || (ctx.mode === 'live' && !ctx.worker && (await switchPending(ctx)))) {
      if (!replay) {
        queueMainInbound(ctx.store.db, ctx.paths.home, message, ctx.clock.now())
        ctx.wakeSupervisor?.()
      }
      return false
    }
    await channel(message)
    return true
  }
}

type MainEmitter = ReturnType<typeof mainEmitter>

export async function deliverMain(ctx: BridgeContext, emit: MainEmitter | undefined, n: Notification, replay: boolean) {
  if (ctx.closing) throw new BridgeStopping()
  notePeerTaint(ctx, n)
  ctx.seen.hold(n)
  return emit ? emit(n, replay) : false
}

const removeRow = (db: Database, id: number) => db.query('DELETE FROM main_inbound WHERE id=?').run(id)
/** A row the owner decides about goes: silently when Main surely got it, else once the question is queued. */
function decide(ctx: BridgeContext, row: number, n: Notification) {
  if (settled(ctx, n)) removeRow(ctx.store.db, row)
  // not waited for: the relay may be away, and the next message must not wait
  else void askIfArrived(ctx, n, n.meta.thread_id, () => void removeRow(ctx.store.db, row))
}
/** After a read by SDK Main: what it was not handed because an earlier session or a pane may have had it. */
export function askAboutHeld(ctx: BridgeContext) {
  for (const { id, n } of held(ctx.store.db)) decide(ctx, id, n)
}

/** An SDK bridge can exit with unread messages while Main changes back to a pane.
 * The pane takes over once the switch finishes: what no session was handed is delivered, and what one was handed is the owner's to decide. */
const paneRecovered = new WeakSet<Database>()
const replaying = new WeakSet<Database>()
export async function replayMainInbound(ctx: BridgeContext, emit?: MainEmitter) {
  if (!emit || ctx.mode !== 'live' || ctx.worker || ctx.env.mainSdk || ctx.closing) return
  const db = ctx.store.db
  if (replaying.has(db)) return
  replaying.add(db)
  try {
    await switchPending(ctx) // the poll looks at the hold even with nothing queued: the 15-minute notice lands on time, not at the next message
    await replay(ctx, emit)
  } catch (e) {
    ctx.log.warn('Main inbox replay failed', { error: (e as Error).message })
  } finally {
    replaying.delete(db)
  }
}
async function replay(ctx: BridgeContext, emit: MainEmitter) {
  const db = ctx.store.db
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='main_inbound'").get()) return
  prepare(db, ctx.clock.now())
  if (!paneRecovered.has(db)) {
    if (await switchPending(ctx)) return
    db.run('UPDATE main_inbound SET batch_id=NULL, was_claimed=1 WHERE batch_id IS NOT NULL')
    paneRecovered.add(db)
  }
  const ids = db
    .query<{ id: number }, []>('SELECT id FROM main_inbound WHERE batch_id IS NULL ORDER BY id')
    .all()
    .map((r) => r.id)
  for (const id of ids) {
    if (await switchPending(ctx)) return
    // read only now: the owner may have edited or withdrawn it while an earlier one was handed over
    const row = db
      .query<{ id: number; notification: string; was_claimed: number | null }, [number]>(
        'SELECT id,notification,was_claimed FROM main_inbound WHERE id=? AND batch_id IS NULL',
      )
      .get(id)
    if (!row) continue
    const message = decodeNotification(row.notification)
    if (!message) {
      db.transaction(() => {
        db.run('CREATE TABLE IF NOT EXISTS main_inbound_dead (id INTEGER PRIMARY KEY, notification TEXT NOT NULL)')
        db.query('INSERT INTO main_inbound_dead SELECT id,notification FROM main_inbound WHERE id=?').run(row.id)
        db.query('DELETE FROM main_inbound WHERE id=?').run(row.id)
      }).immediate()
      await postSystemNotice(
        ctx,
        'Main could not read a queued message. Its original was saved on this computer. Please send the message again.',
      )
      continue
    }
    if (row.was_claimed && ownerDecides(message)) {
      decide(ctx, row.id, message)
      continue
    }
    const notice = row.was_claimed
      ? redelivered({ ...message, meta: { ...message.meta, delivery_id: String(row.id) } }, 'handoff')
      : message
    // marked while it is on its way: a crash in between leaves it as one Main may have
    const mark = (claimed: number | null) =>
      db.query('UPDATE main_inbound SET was_claimed=? WHERE id=?').run(claimed, row.id)
    let delivered = false
    handing.add(row.id)
    try {
      mark(1)
      delivered = await deliverMain(ctx, emit, notice, true)
      if (!delivered) return
      removeRow(db, row.id)
    } finally {
      handing.delete(row.id)
      if (!delivered) mark(row.was_claimed)
    }
  }
}

function decodeNotification(raw: string): Notification | undefined {
  try {
    const n = JSON.parse(raw)
    if (
      typeof n?.content === 'string' &&
      n.meta &&
      typeof n.meta === 'object' &&
      !Array.isArray(n.meta) &&
      Object.values(n.meta).every((v) => typeof v === 'string')
    )
      return n
  } catch {
    /* A damaged row is kept in main_inbound_dead. */
  }
}
