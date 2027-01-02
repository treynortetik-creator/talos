// Raises "Sign in to <server>" for each MCP server of Main's session that needs one, once while it needs one. Main's host reads the
// session's status after init and after a reconnect and writes the list (session/mcp-signin-needs.ts); this reads it from the bridge's
// periodic tick. The card holds the server's name and its configured host and NO sign-in address: its button sends the owner's signed
// `mcp_sign_in_start`, and only that signed frame makes the session ask for a page (mcp-signin-reads.ts). The agent cannot raise or
// forge it: the row is the bridge's own (CARD_KIND_TABLE.mcp_signin is bridge-only) and the files the list travels in are denied to every
// session (mcp-signin-files.ts).
import { join } from 'node:path'
import { isMcpConnector, type MessageActionT } from '@talos-app/protocol'
import { type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from './context.ts'
import { readJsonFile, writeJsonAtomic } from './fsutil.ts'
import { sdkMainState } from './main-wake.ts'
import { MCP_SIGNIN_RAISED_FILE } from './mcp-signin-files.ts'
import { mcpNameOk } from './mcp-signin-reads.ts'
import { readMcpNeeds, readThreadNeeds } from './session/mcp-signin-needs.ts'

/** A card that could not be posted is tried again after this. */
export const MCP_CARD_RETRY_MS = 30_000

/** A claude.ai connector is signed in at claude.ai, not by Talos: no card and no note for it (the Tools tab shows it). */
const asks = (name: string) => mcpNameOk(name) && !isMcpConnector(name)

type Entry = { epoch: string; server: string; at: number; thread?: string; retryAt?: number }
const raised = new WeakMap<object, Map<string, Entry>>()
const working = new WeakSet<object>()
/** What was already raised, kept on disk so a bridge restart does not post the same cards and notes again. */

function loadRaised(home: string): Map<string, Entry> {
  const out = new Map<string, Entry>()
  const f = readJsonFile<unknown>(join(home, MCP_SIGNIN_RAISED_FILE))
  if (!Array.isArray(f)) return out
  for (const x of f.slice(0, 500)) {
    const e = x as Partial<Entry> | null
    if (!e || typeof e.epoch !== 'string' || typeof e.server !== 'string' || typeof e.at !== 'number') continue
    if (e.thread !== undefined && typeof e.thread !== 'string') continue
    const key = e.thread === undefined ? `main\0${e.server}` : `thread\0${e.thread}\0${e.server}`
    out.set(key, {
      epoch: e.epoch,
      server: e.server,
      at: e.at,
      ...(e.thread === undefined ? {} : { thread: e.thread }),
    })
  }
  return out
}

/** Writes the posted entries (a card waiting for a retry is not one) when they changed since they were last written. */
function saveRaised(home: string, map: Map<string, Entry>, last: { json: string }): void {
  const posted = [...map.values()].filter((e) => e.retryAt === undefined)
  const json = JSON.stringify(posted)
  if (json === last.json) return
  try {
    writeJsonAtomic(join(home, MCP_SIGNIN_RAISED_FILE), posted, 0o600, { stem: true })
    last.json = json
  } catch {
    // tried again at the next tick
  }
}
const lastSaved = new WeakMap<object, { json: string }>()

/** Reads the host's list and posts the cards that are due. Never rejects; one run at a time. */
export async function raiseMcpSignInCards(ctx: BridgeContext): Promise<void> {
  if (!ctx.env?.mainSdk || working.has(ctx)) return
  working.add(ctx)
  try {
    const now = ctx.clock.now()
    let map = raised.get(ctx)
    if (!map) {
      map = loadRaised(ctx.paths.home)
      raised.set(ctx, map)
      lastSaved.set(ctx, { json: JSON.stringify([...map.values()]) })
    }
    const run = sdkMainState(ctx.paths.home, now)?.epoch
    const needs = run === undefined ? undefined : readMcpNeeds(ctx.paths.home)
    const current = needs && needs.epoch === run ? needs : undefined
    const want = new Map((current?.servers ?? []).filter((s) => asks(s.name)).map((s) => [s.name, s]))
    // an entry goes when a list of the running Main shows its server connected or gone (finished elsewhere, or after a reconnect); one
    // that is still connecting keeps it. Not when the epoch changes: Main gets a new one at every turn, and each message would bring the same card again. A server that needs one
    // again later (a token that ran out) leaves the list first and so gets a new card. Never by age: a server the owner leaves signed out
    // would otherwise get a fresh card every few minutes. A card that failed to post is retried.
    const settled = (name: string) => current && !want.has(name) && !current.unsettled?.includes(name)
    for (const [key, e] of map)
      if (e.thread === undefined && (settled(e.server) || (e.retryAt !== undefined && now >= e.retryAt)))
        map.delete(key)
    if (run !== undefined)
      for (const [name, need] of want) {
        const key = `main\0${name}`
        if (map.has(key)) continue
        map.set(key, { epoch: run, server: name, at: now }) // reserved before the post: a second tick finds it
        const action: MessageActionT = { kind: 'mcp_signin', server: name, ...(need.host ? { host: need.host } : {}) }
        try {
          await postSystemNotice(ctx, `Sign in to ${name}`, {
            thread: defaultThreadRef(ctx),
            actions: [action],
            throwIfUnsent: true,
          })
        } catch (e) {
          // tried again soon, not at every tick
          map.set(key, { epoch: run, server: name, at: now, retryAt: now + MCP_CARD_RETRY_MS })
          ctx.log.warn('mcp sign-in card not posted', { error: (e as Error).message.slice(0, 120) })
        }
      }
    await raiseThreadNotes(ctx, map, run, now)
  } catch (e) {
    ctx.log.warn('mcp sign-in cards failed', { error: (e as Error).message.slice(0, 120) })
  } finally {
    const map = raised.get(ctx)
    const last = lastSaved.get(ctx)
    if (map && last) saveRaised(ctx.paths.home, map, last)
    working.delete(ctx)
  }
}

/**
 * The short note a thread shows for a server its own session reported as needing a sign-in: "Sign in to <name>". It holds no
 * address; its one tap is the owner-signed start for MAIN's session (the thread never signs in itself). One note per (thread, server) while
 * the server keeps being reported; when it is not reported any more (signed in, then `/mcp reconnect` read) a later report gets a new note.
 * The thread runners write the list (session/mcp-signin-needs.ts, a file no session can read); only the bridge posts the note.
 */
async function raiseThreadNotes(
  ctx: BridgeContext,
  map: Map<string, Entry>,
  run: string | undefined,
  now: number,
): Promise<void> {
  const reported = readThreadNeeds(ctx.paths.home)
  for (const [key, e] of map) if (e.thread !== undefined && !reported[e.thread]?.includes(e.server)) map.delete(key)
  for (const [thread, names] of Object.entries(reported)) {
    for (const name of names) {
      if (!asks(name) || !mcpNameOk(thread)) continue
      const key = `thread\0${thread}\0${name}`
      if (map.has(key)) continue
      map.set(key, { epoch: run ?? '', server: name, thread, at: now })
      const action: MessageActionT = { kind: 'mcp_signin', server: name, thread }
      try {
        await postSystemNotice(ctx, `Sign in to ${name}`, {
          thread: threadRef(ctx, thread),
          actions: [action],
          throwIfUnsent: true,
        })
      } catch (e) {
        map.delete(key) // tried again at the next tick
        ctx.log.warn('mcp sign-in note not posted', { error: (e as Error).message.slice(0, 120) })
      }
    }
  }
}
