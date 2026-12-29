// The bridge keeps its own online relay on the newest release (docs/deploy-railway.md "Keeping a release relay up to date").
//
// On the bridge's poll (bridge.ts `notes`), when the owner connected the relay (`talos-app relay connect`, or the Mac app set it up)
// and auto-update is on:
//   - at most once an hour it asks the relay which release it is on and compares it with the published releases;
//   - only when the relay is behind, :stable is ready and this release was not already tried, it sends ONE redeploy request
//     and says so in the default thread ("updating to X");
//   - it then follows that one attempt (a look at most every 20 s): "is on X" when the relay says so, or "didn't update" with the plain
//     reason when Railway or the app said no, or when the relay did not move in ten minutes;
//   - a failed release is not tried again by itself for 24 hours, and never when the relay did not come back from it: the owner may have
//     put the old version back (`talos-app relay update` still can).
// The rows are fixed sentences; the only variable text is a version that passed the strict X.Y.Z check and one of our own reasons.
// The state is relay-auto.json (files.ts), so a restart neither repeats a request nor loses the attempt it was following.
// A row that could not be posted is kept there too (with its message id) and posted at a later look, so a restart does not lose it.
import type { RelayConnectFileT, SecretStore } from '@talos-app/protocol'
import { newId } from '@talos-app/protocol'
import { createGuardedFetch, type GuardedFetch } from '@talos-app/protocol/guarded-fetch'
import { type BridgeContext, postSystemNotice } from '../context.ts'
import { readJsonCapped } from '../json-capped.ts'
import { RelayHttp } from '../relay-http.ts'
import { compareSemver, feedDeps, loadReleases, relayReleaseState } from '../release-feed.ts'
import { openSecretStore } from '../secrets/store.ts'
import {
  type Attempt,
  type AutoState,
  addPending,
  pinAppRelayHost,
  RELAY_PAUSED_TEXT,
  readConnection,
  readState,
  relayMatchesConnection,
  removePending,
  tokenAccountOf,
  writeState,
} from './files.ts'
import type { RailwayOptions } from './railway.ts'
import { appDetail, appFailureText, appResult, requestRedeploy } from './redeploy.ts'

const HOUR_MS = 3_600_000
export const AUTO_RETRY_MS = 24 * HOUR_MS
export const AUTO_WINDOW_MS = 10 * 60_000
const FOLLOW_EVERY_MS = 20_000
const SEMVER = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/

/** `railway`: tests hand in their stand-in Railway here (relay/cli.ts RelayCliDeps), never the process-wide seam. */
export type AutoDeps = { secrets?: SecretStore; railway?: RailwayOptions; registry?: GuardedFetch }
/** `id`: the message id, the same on every try of one notice. */
type Post = (text: string, id?: string) => Promise<unknown>

const running = new WeakMap<object, Promise<unknown>>()

/** One look. Calls on the same store run one after the other (the poll can overlap itself). Returns how many rows it posted. */
export function noteRelay(
  ctx: BridgeContext,
  post: Post = (t, id) => postSystemNotice(ctx, t, { silent: true, throwIfUnsent: true, ...(id ? { id } : {}) }),
  deps: AutoDeps = {},
): Promise<number> {
  const prev = running.get(ctx.store) ?? Promise.resolve()
  const next = prev.then(() => look(ctx, post, deps))
  running.set(
    ctx.store,
    next.catch(() => undefined),
  )
  return next
}

const failedRow = (release: string, why: string): string =>
  `Your online relay didn't update to ${release}: ${why}. Run talos-app relay update to try again.`
const noTrailingDot = (s: string): string => s.replace(/[.\s]+$/, '')

// Publishing can precede the :stable move by 15 minutes. An early redeploy spends the only attempt for 24 hours.
async function imageReady(
  target: string,
  updatedAt: number | undefined,
  now: number,
  send: GuardedFetch = createGuardedFetch(),
): Promise<boolean> {
  const image = 'treynortetik-creator/talos-relay'
  const signal = AbortSignal.timeout(10_000)
  try {
    const res = await send(`https://ghcr.io/token?scope=repository:${image}:pull`, { signal })
    const token = res.status === 200 && ((await readJsonCapped(res)) as { token?: unknown } | null)?.token
    if (typeof token === 'string' && token) {
      const accept =
        'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
      const digest = async (tag: string) => {
        const head = await send(`https://ghcr.io/v2/${image}/manifests/${tag}`, {
          method: 'HEAD',
          signal,
          headers: { authorization: `Bearer ${token}`, accept },
        })
        const value = head.headers.get('docker-content-digest')
        return head.status === 200 && value && /^sha256:[a-f0-9]{64}$/.test(value) ? value : undefined
      }
      const [stable, version] = await Promise.all([digest('stable'), digest(target)])
      if (stable) return stable === version
    }
  } catch {
    // If the registry request fails, fall back to the release's last update.
  }
  return updatedAt !== undefined && now - updatedAt >= 20 * 60_000
}

async function look(ctx: BridgeContext, post: Post, deps: AutoDeps): Promise<number> {
  if (ctx.mode !== 'live' || ctx.worker) return 0
  const home = ctx.env.home
  if (!readConnection(home) || !ctx.env.relayUrl) return 0
  // an app-made connection without `relay_host` gets the configured one recorded first; when that cannot be written nothing is
  // redeployed this run (the next look tries again)
  const pin = pinAppRelayHost(home, ctx.env.relayUrl, (l) => ctx.log.info(l))
  if (pin === 'failed') {
    ctx.log.warn('relay: could not record the relay address, so automatic updates wait')
    return 0
  }
  if (pin === 'skipped') return 0 // the file changed under the pin (a connect landed): nothing this run, the next look pins again
  const first = readConnection(home)
  const conn = first?.file
  if (!conn) return 0
  const matches = relayMatchesConnection(conn, ctx.env.relayUrl)
  const delivered = await flushPending(ctx, post, readState(home))
  // a changed relay address (or a connection that records none) never redeploys: the owner is told once, then it stays quiet
  if (!matches) return delivered + (await pausedNotice(ctx, post))
  const state = readState(home)
  if (state.paused) {
    const { paused: _was, ...rest } = state
    writeState(home, rest)
  }
  const now = ctx.clock.now()
  // an attempt already sent is followed to its end even if auto-update was turned off since (it only stops new ones)
  if (state.attempt?.state === 'sent') return delivered + (await follow(ctx, conn, state.attempt, now, post))
  if (!conn.auto_update) return 0
  // looked within the hour (a clock that went back is not "within")
  if (state.checked_at !== undefined && now >= state.checked_at && now - state.checked_at < HOUR_MS) return 0
  writeState(home, { ...state, checked_at: now })

  const http = new RelayHttp(ctx.env.relayUrl, () => {
    throw new Error('no key needed')
  })
  let health: Awaited<ReturnType<RelayHttp['healthz']>>
  try {
    health = await http.healthz()
  } catch {
    return 0 // not reachable now: the next look, in an hour
  }
  if (typeof health.release !== 'string') return 0 // a relay from main (or too old to say): never redeployed from releases
  const got = await loadReleases(feedDeps(ctx.env, ctx.clock.now))
  const verdict = relayReleaseState({ release: health.release, version: health.version }, got.versions, got.failure)
  if (verdict.state !== 'behind') return 0
  const target = verdict.latest
  if (!(await imageReady(target, got.updated_at, now, deps.registry))) return 0
  // the owner may have turned auto-update off or disconnected while the checks above were out: no new attempt then
  const freshConn = readConnection(home)
  const fresh = freshConn?.file
  if (!fresh?.auto_update) return 0
  // the request is built from this re-read file, so the address is checked against it, not only the first read
  if (!relayMatchesConnection(fresh, ctx.env.relayUrl)) return 0
  // a manual update may have run while the checks above were out: its attempt is on disk now, so read it again before claiming
  const last = readState(home).attempt
  if (last?.state === 'sent') return 0
  if (last?.release === target && last.took_down) return 0
  const failedAt = last?.failed_at ?? last?.at ?? 0
  if (last?.release === target && (last.state !== 'failed' || now < failedAt || now - failedAt < AUTO_RETRY_MS))
    return 0

  // the attempt is on disk BEFORE the request goes out: a crash in between never sends a second one
  const attempt: Attempt = { release: target, at: now, state: 'sent', by: 'auto', via: conn.via }
  writeState(home, { v: 1, checked_at: now, attempt })
  const secrets = async () => deps.secrets ?? (await openSecretStore({ home }))
  // the request names the token of the file as it is NOW (a connect may have replaced the file, and its token, during the checks)
  const out = await requestRedeploy(fresh, target, {
    home,
    now: ctx.clock.now,
    secrets,
    account: tokenAccountOf(freshConn),
    ...(deps.railway ? { railway: deps.railway } : {}),
  })
  if (!out.ok) {
    writeState(home, {
      v: 1,
      checked_at: now,
      attempt: { ...attempt, state: 'failed', failed_at: now, reason: out.short },
    })
    return tell(ctx, post, failedRow(target, out.short))
  }
  writeState(home, {
    v: 1,
    checked_at: now,
    attempt: { ...attempt, ...(out.id ? { id: out.id } : {}), polled_at: now },
  })
  return tell(ctx, post, `Your online relay is updating to ${target}.`)
}

/** Follows the attempt that was sent: the app's answer, the relay's own release, or the ten minutes running out. */
async function follow(
  ctx: BridgeContext,
  conn: RelayConnectFileT,
  a: Attempt,
  now: number,
  post: Post,
): Promise<number> {
  const home = ctx.env.home
  if (a.polled_at !== undefined && now >= a.polled_at && now - a.polled_at < FOLLOW_EVERY_MS) return 0
  const read = a
  // a clock that went back since the attempt began: count the ten minutes from now, not from a time that has not come yet
  if (now < a.at) a = { ...a, at: now }
  const quiet = a.by !== 'auto' // an update the owner ran himself is not announced again
  // The state is read again right before each write: the health read above can take 15 s, and `relay update` may have replaced the claim
  // since. Only the attempt this look read (same release, `at` and `by`) is written to; false: someone else's, left as it is.
  const save = (next: Attempt | undefined): boolean => {
    const { attempt: onDisk, ...rest } = readState(home)
    if (!onDisk || onDisk.release !== read.release || onDisk.at !== read.at || onDisk.by !== read.by) return false
    writeState(home, next ? { ...rest, attempt: next } : rest)
    return true
  }
  let on: string | undefined
  try {
    const h = await new RelayHttp(ctx.env.relayUrl as string, () => {
      throw new Error('no key needed')
    }).healthz()
    if (typeof h.release === 'string' && SEMVER.test(h.release)) on = h.release
  } catch {
    // restarting: still waiting
  }
  if (on !== undefined && compareSemver(on, a.release) >= 0) {
    if (!save({ ...a, state: 'on', polled_at: now })) return 0
    return quiet ? 0 : tell(ctx, post, `Your online relay is on ${on}.`)
  }
  // the relay on the target is the proof (as in `relay update`): an app answer that said no does not undo it, so health is read first
  const result = appResult(conn, home, a.id, a.release)
  if (result.state === 'failed') {
    const why = noTrailingDot(appFailureText(result.code))
    const detail = appDetail(result.detail)
    if (!save({ ...a, state: 'failed', failed_at: now, reason: why, ...(detail ? { detail } : {}) })) return 0
    return quiet ? 0 : tell(ctx, post, failedRow(a.release, why))
  }
  if (Math.max(0, now - a.at) > AUTO_WINDOW_MS) {
    // A claim from `relay update` that has no id, on a relay that answers and never moved, may never have been sent (the command was
    // killed after writing it): it is dropped, not failed, so the next hourly look can try again instead of waiting 24 hours.
    // `relay update` never refreshes checked_at, so it is set to now here: the next look is a full hour away, not the next tick.
    if (a.by === 'cli' && a.id === undefined && on !== undefined) {
      const { attempt: onDisk, ...rest } = readState(home)
      if (onDisk && onDisk.release === read.release && onDisk.at === read.at && onDisk.by === read.by)
        writeState(home, { ...rest, checked_at: now })
      return 0
    }
    const down = on === undefined
    const why = down ? 'it did not come back within ten minutes' : `it was still on ${on} ten minutes later`
    if (!save({ ...a, state: 'failed', failed_at: now, reason: why, ...(down ? { took_down: true } : {}) })) return 0
    return quiet ? 0 : tell(ctx, post, failedRow(a.release, down ? `${why}. Talos won't send it again by itself` : why))
  }
  save({ ...a, polled_at: now })
  return 0
}

/** A notice that failed to post is kept (relay-auto.json) and tried again at the next look, with the same message id. */
async function tell(ctx: BridgeContext, post: Post, text: string): Promise<number> {
  const id = newId('m')
  try {
    await post(text, id)
    return 1
  } catch (e) {
    ctx.log.warn('relay update row not posted', { error: (e as Error).message })
    try {
      addPending(ctx.env.home, { id, text })
    } catch {
      // the state file cannot be written: the notice is lost, as it was before
    }
    return 0
  }
}

/** Queues the "paused" notice once per mismatch (kept with its id like any notice) and posts it. Neither the token nor a host is in it. */
async function pausedNotice(ctx: BridgeContext, post: Post): Promise<number> {
  const home = ctx.env.home
  if (readState(home).paused) return 0
  try {
    addPending(home, { id: newId('m'), text: RELAY_PAUSED_TEXT })
    writeState(home, { ...readState(home), paused: true })
  } catch {
    return 0 // the state file cannot be written: nothing was queued, the next look tries again
  }
  return flushPending(ctx, post, readState(home))
}

async function flushPending(ctx: BridgeContext, post: Post, state: AutoState): Promise<number> {
  let n = 0
  for (const p of state.pending ?? []) {
    try {
      await post(p.text, p.id)
      removePending(ctx.env.home, p.id)
      n++
    } catch (e) {
      ctx.log.warn('relay update row still not posted', { error: (e as Error).message })
      break // in order: a later notice does not pass an earlier one
    }
  }
  return n
}
