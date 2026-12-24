// "Show on the Lock Screen" (#1713): the iPhone app's switch, and the page's half of the box. The shell watches for the two Live Activity
// tokens iOS hands out; this signs each with the device key (like the notification token) and gives it to the relay. The relay does the
// rest (core/follow.ts). Names, sealed per pairing, show unless "Show thread names" is Never, and need no work here.
//
//   Starts OFF in the trial build (2026-12-23): the shell listens only after the owner turns the switch on.
//   Off ends the box that is showing and tells the relay to forget this phone's tokens.
//   An older relay answers 404 for the route and the row says the server needs an update; an older app has no plugin and no row.
import type { ApnsEnvT } from '@talos-app/protocol'
import { create } from 'zustand'
import type { TalosClient } from '../../lib/client.ts'
import { createHttp, type Http, HttpError } from '../../lib/http.ts'
import {
  type FollowToken,
  followAvailable,
  followStatus,
  onFollowToken,
  setFollowEnabled,
} from '../../lib/nativeFollow.ts'

export type FollowView =
  | { kind: 'hidden' }
  | { kind: 'checking' }
  /** iOS older than 17.2, or Live Activities are off for Talos in iPhone Settings. */
  | { kind: 'unsupported' }
  /** The Talos server is older than this feature, or has no Apple push key. */
  | { kind: 'needs_server' }
  | { kind: 'on' }
  | { kind: 'off' }
export const useFollow = create<{ view: FollowView; busy: boolean }>(() => ({
  view: followAvailable() ? { kind: 'checking' } : { kind: 'hidden' },
  busy: false,
}))
const setView = (view: FollowView) => useFollow.setState({ view })

type Deps = { client: TalosClient; http?: Http; scope?: unknown; now?: () => Date }
const defaultHttp = createHttp()

function nonce(): string {
  const b = new Uint8Array(18)
  crypto.getRandomValues(b)
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

type Body =
  | {
      op: 'register'
      env: ApnsEnvT
      mark: string
      start_token?: string
      activity_token?: string
      ended_token?: string
    }
  | { op: 'unregister' }

/** Signed by the device key, like the notification token: the relay takes it only from this session's pinned device, fresh, once. */
async function post(d: Deps, body: Body): Promise<'ok' | 'needs_server' | 'failed'> {
  try {
    const frame = await d.client.signOwnerFrame({
      v: 1,
      type: 'push.activity',
      ...body,
      ts: (d.now?.() ?? new Date()).toISOString(),
      nonce: nonce(),
    })
    await (d.http ?? defaultHttp).json('POST', '/api/push/activity', frame)
    return 'ok'
  } catch (e) {
    // 404: a relay from before this feature has no such route. 409 not_configured: no Apple push key on it.
    if (e instanceof HttpError && (e.status === 404 || e.status === 409)) return 'needs_server'
    return 'failed'
  }
}

/** The switch is on the phone, but the relay is this page's own: with the switch off, each relay is told once (kept on this origin) to forget the phone's tokens. */
const TOLD_OFF = 'talos.follow.relay-told-off'
function toldOff(set?: boolean): boolean {
  try {
    if (set === undefined) return globalThis.localStorage?.getItem(TOLD_OFF) === '1'
    if (set) globalThis.localStorage?.setItem(TOLD_OFF, '1')
    else globalThis.localStorage?.removeItem(TOLD_OFF)
  } catch {
    /* no storage: it is just told again next load */
  }
  return set === true
}

let stopListening: (() => void) | null = null
/** One write at a time, in order, so a start token never lands after the Off that followed it. */
let queue: Promise<unknown> = Promise.resolve()
/** The last token of each kind that reached the relay, so the same one handed over again is not posted again. */
let posted = new Map<string, string>()
/** Bumped by every listen and every stop: a retry from an earlier one gives up. */
let generation = 0
/** Pauses before each retry of a failed post: a bad signal passes, a server that is down gets a few chances and then waits for the next page load. */
export const RETRY_MS = [5_000, 30_000, 120_000, 600_000] as const

function bodyFor(t: FollowToken): Body {
  return t.kind === 'start'
    ? { op: 'register', env: t.env, mark: t.mark, start_token: t.token }
    : t.kind === 'activity'
      ? { op: 'register', env: t.env, mark: t.mark, activity_token: t.token }
      : { op: 'register', env: t.env, mark: t.mark, ended_token: t.token }
}

function listen(d: Deps): void {
  stopListening?.()
  const mine = ++generation
  stopListening = onFollowToken((t: FollowToken) => {
    const id = `${t.kind}:${t.mark}`
    if (posted.get(id) === t.token) return
    const attempt = async (n: number): Promise<void> => {
      if (mine !== generation) return
      const r = await post(d, bodyFor(t))
      if (r === 'ok') return void posted.set(id, t.token)
      if (r === 'needs_server') return setView({ kind: 'needs_server' })
      const pause = RETRY_MS[n]
      if (pause === undefined) return
      setTimeout(() => {
        queue = queue.then(() => attempt(n + 1))
      }, pause)
    }
    queue = queue.then(() => attempt(0))
  }, d.scope ?? globalThis)
}

/** Once per page load, after sign-in: reads the shell's state and, when the switch is on, starts handing tokens to the relay. */
export async function startFollowOnOpen(d: Deps): Promise<void> {
  const scope = d.scope ?? globalThis
  if (!followAvailable(scope)) return
  const st = await followStatus(scope)
  if (!st) return setView({ kind: 'hidden' }) // an older shell with no answer: nothing to show
  if (!st.enabled) {
    setView({ kind: 'off' })
    // Off is the whole phone's switch, but only the Mac that was open when it was flipped heard it: this one is told once as well.
    if (!toldOff()) {
      queue = queue.then(async () => {
        if ((await post(d, { op: 'unregister' })) === 'ok') toldOff(true)
      })
      await queue
    }
    return
  }
  toldOff(false)
  if (!st.supported) return setView({ kind: 'unsupported' })
  setView({ kind: 'on' })
  listen(d)
}

/** The owner's tap on the switch. */
export async function setFollow(d: Deps, on: boolean): Promise<void> {
  const scope = d.scope ?? globalThis
  if (!followAvailable(scope) || useFollow.getState().busy) return
  useFollow.setState({ busy: true })
  try {
    if (!(await setFollowEnabled(on, scope))) return
    if (on) {
      toldOff(false)
      await startFollowOnOpen(d)
    } else {
      stopListening?.()
      stopListening = null
      generation++
      posted = new Map()
      setView({ kind: 'off' })
      queue = queue.then(async () => {
        if ((await post(d, { op: 'unregister' })) === 'ok') toldOff(true)
      })
      await queue
    }
  } finally {
    useFollow.setState({ busy: false })
  }
}
