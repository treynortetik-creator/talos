// What can break in the folder of the server inside the Mac app, and what happens then (own-server.ts, at each `on`). The person's messages,
// threads and schedules are in the bridge's own store, so the server may begin with new data; what was there is put aside, never deleted.
import { Database } from 'bun:sqlite'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from './config.ts'
import { type BridgeContext, postSystemNotice } from './context.ts'
import { AGAIN, ownWindowMark } from './enroll-files.ts'
import { writeFileAtomic } from './fsutil.ts'
import { isDamage } from './history-recover.ts'
import { certificateIn, ownServerPaths } from './own-server-files.ts'
import { ensureEnvFile, parseEnvFile, readOr } from './relay-local-core.ts'

/** The data can't be used: SQLite says that the file is damaged, or it is gone or empty, or it knows no device (`held`: it did know
 * one). A busy file or a full disk is neither. */
function dataLost(path: string, held: boolean): boolean {
  if (!existsSync(path)) return held
  let db: Database | undefined
  try {
    db = new Database(path, { readwrite: true, create: false })
    db.run('PRAGMA busy_timeout = 5000')
    const [row] = db.query('PRAGMA quick_check(1)').all() as { quick_check?: unknown }[]
    if (row?.quick_check !== 'ok') return true
    if (!held) return false
    // a server that found nothing at its start made this one anew, and looks healthy
    const made = db.query("SELECT 1 FROM sqlite_master WHERE name = 'auth_devices'").get()
    return !made || !db.query('SELECT 1 FROM auth_devices LIMIT 1').get()
  } catch (e) {
    return isDamage(e)
  } finally {
    db?.close()
  }
}

/** The key that opens the data is there and whole. */
const dataKeyGood = (env: string) =>
  /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(parseEnvFile(readOr(env)).get('DATA_KEY') ?? '')

function certificateGood(pem: string): boolean {
  try {
    return new X509Certificate(certificateIn(pem) ?? '').checkPrivateKey(createPrivateKey(pem))
  } catch {
    return false
  }
}

export type Broken = { data: boolean; key: boolean; tls: boolean }

/**
 * Undefined when everything is whole, or nothing was made yet. `known`: this Mac trusts a window, so the server knew it. While that window
 * is on its way back to a server that began anew (AGAIN), the server knows none yet.
 */
export function whatIsBroken(home: string, known: boolean): Broken | undefined {
  const p = ownServerPaths(home)
  const db = join(p.data, 'relay.sqlite')
  const lost = existsSync(p.lost)
  if (!lost && !existsSync(p.env) && !existsSync(db)) return undefined
  const key = !dataKeyGood(p.env)
  const held = known && !ownWindowMark(paths(home).ownWindowUsed).startsWith(AGAIN)
  const b = { data: lost || key || dataLost(db, held), key, tls: existsSync(p.tls) && !certificateGood(readOr(p.tls)) }
  if (!key) ensureEnvFile(p.env) // a push key that is missing is made anew: nothing is closed with it
  return b.data || b.tls ? b : undefined
}

/** Moves what is broken into a folder with the date. The server must be stopped. The data goes along with a lost key: it can't be read. */
export function putAside(home: string, b: Broken, now: number): string {
  const p = ownServerPaths(home)
  const at = new Date(now - new Date(now).getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
  let to = join(p.dir, `damaged-${at.replaceAll(':', '-')}`)
  while (existsSync(to)) to += '-2'
  mkdirSync(to, { recursive: true, mode: 0o700 })
  for (const [broken, path, name] of [
    [b.data, p.data, 'data'],
    [b.data, p.lost, 'data-lost'], // after the data: cut short in between, the server still waits
    [b.key, p.env, 'server.env'],
    [b.tls, p.tls, 'tls.pem'],
  ] as const)
    if (broken && existsSync(path)) renameSync(path, join(to, name))
  return to
}

/** The window is connected: what let it come back without a click is used up, and an earlier "Sign out" is over. The next loss gives it anew. */
export function windowIsBack(ctx: BridgeContext, at: string): void {
  try {
    const mark = paths(ctx.env.home).ownWindowUsed
    if (ownWindowMark(mark).startsWith(AGAIN)) writeFileAtomic(mark, `${at} again\n`, 0o600, { durable: true })
    const p = ownServerPaths(ctx.env.home)
    for (const done of [p.signedOut, p.moved]) rmSync(done, { force: true })
  } catch (e) {
    ctx.log.warn('own-window mark not used up', { error: (e as Error).message }) // the device is connected all the same
  }
}

export const RENEWED_LINE =
  'The data of the Talos server on this Mac was damaged, so Talos started it again with new data. Your messages, threads and schedules are all here.'

/** Said once, in the chat, when this Mac's window is back at a server that began anew. */
export async function tellServerRenewed(ctx: BridgeContext): Promise<void> {
  const mark = ownServerPaths(ctx.env.home).renewed
  if (!existsSync(mark)) return
  await postSystemNotice(ctx, RENEWED_LINE, { agentText: RENEWED_LINE, throwIfUnsent: true })
  rmSync(mark, { force: true })
}
