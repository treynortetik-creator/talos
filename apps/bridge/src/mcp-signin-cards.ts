// Raises "Sign in to <server>" for each MCP server of Main's session that needs one, once per (epoch of Main, server). Main's host reads the
// session's status after init and after a reconnect and writes the list (session/mcp-signin-needs.ts); this reads it from the bridge's
// periodic tick. The card holds the server's name and its configured host and NO sign-in address: its button sends the owner's signed
// `mcp_sign_in_start`, and only that signed frame makes the session ask for a page (mcp-signin-reads.ts). The agent cannot raise or
// forge it: the row is the bridge's own (CARD_KIND_TABLE.mcp_signin is bridge-only) and the files the list travels in are denied to every
// session (mcp-signin-files.ts).
import { MCP_SERVER_NAME_MAX, type MessageActionT } from '@talos-app/protocol'
import { type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from './context.ts'
import { sdkMainState } from './main-wake.ts'
import { readMcpNeeds, readThreadNeeds } from './session/mcp-signin-needs.ts'

/** A card that could not be posted is tried again after this. */
export const MCP_CARD_RETRY_MS = 30_000

type Entry = { epoch: string; server: string; at: number; thread?: string; retryAt?: number }
const raised = new WeakMap<object, Map<string, Entry>>()
const working = new WeakSet<object>()

const nameOk = (s: string) => s.length > 0 && s.length <= MCP_SERVER_NAME_MAX && !/[\s\p{Cc}\p{Cf}]/u.test(s)

/** Reads the host's list and posts the cards that are due. Never rejects; one run at a time. */
export async function raiseMcpSignInCards(ctx: BridgeContext): Promise<void> {
  if (!ctx.env?.mainSdk || working.has(ctx)) return
  working.add(ctx)
  try {
    const now = ctx.clock.now()
    const map = raised.get(ctx) ?? new Map<string, Entry>()
    raised.set(ctx, map)
    const run = sdkMainState(ctx.paths.home, now)?.epoch
    const needs = run === undefined ? undefined : readMcpNeeds(ctx.paths.home)
    const current = needs && needs.epoch === run ? needs : undefined
    const want = new Map((current?.servers ?? []).filter((s) => nameOk(s.name)).map((s) => [s.name, s]))
    // an entry goes when its run is over or its server no longer needs a sign-in (finished elsewhere, or the list was rewritten after a
    // reconnect): a server that needs one again later (a token that ran out) leaves the list first and so gets a new card. Never by age:
    // a server the owner leaves signed out would otherwise get a fresh card every few minutes. A card that failed to post is retried.
    for (const [key, e] of map)
      if (
        e.thread === undefined &&
        (e.epoch !== run || !want.has(e.server) || (e.retryAt !== undefined && now >= e.retryAt))
      )
        map.delete(key)
    if (run === undefined) {
      await raiseThreadNotes(ctx, map, run, now)
      return
    }
    for (const [name, need] of want) {
      const key = `${run}\0${name}`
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
    working.delete(ctx)
  }
}

/**
 * The short note a thread shows for a server its own session reported as needing a sign-in: "Sign in to <name> from Main". It holds no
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
      if (!nameOk(name) || !nameOk(thread)) continue
      const key = `thread\0${thread}\0${name}`
      if (map.has(key)) continue
      map.set(key, { epoch: run ?? '', server: name, thread, at: now })
      const action: MessageActionT = { kind: 'mcp_signin', server: name, thread }
      try {
        await postSystemNotice(ctx, `Sign in to ${name} from Main`, {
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
