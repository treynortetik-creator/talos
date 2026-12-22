// A system row in a thread, posted with only bridge.env and the bridge key: the supervisor's phone line when Main is down.
// It never reads config.json, because the line it carries may be that config.json is damaged (Main then crash-loops and its
// bridge, the usual way to the phone, is down). Deliberately no CLI command: the app draws a system row as a Talos notice,
// so an agent that could post one could pass its own text off as the app's.
//
// R0754: this is one of the few places outside the live bridge that still loads bridge.key, on purpose. It exists to speak when
// Main and its bridge are DOWN, so it cannot ask a live bridge to sign. Only the supervisor (the app, never an agent) calls it:
// supervisor/cli.ts, notices.ts, restart-wiring.ts and worker-config.ts (test/key-audit.test.ts names exactly those). Step 2
// (the key in the Keychain on a Mac, a file only the app and the bridge can open under the sandbox on Linux) is what closes it.
import { type HelperRestartReqT, newId, routes, ThreadId } from '@talos-app/protocol'
import { assertSecureRelayUrl, loadEnv, paths } from './config.ts'
import { replyFrame } from './frames-out.ts'
import { loadBridgeKey } from './keys.ts'
import { RelayHttp } from './relay-http.ts'

type SystemFrame = ReturnType<typeof replyFrame>

/**
 * The reply frame for a system row in `thread`, built once. Throws on a thread id that is not one or on empty text. A caller that
 * may have to send the line again (supervisor/notice-outbox.ts) keeps this frame and posts the SAME one each time: the relay
 * remembers a frame's id, so a repeat of one it already holds is dropped there and the thread never shows the line twice.
 */
export function systemRowFrame(thread: string, text: string, nowMs: number, quiet = false): SystemFrame {
  if (!ThreadId.safeParse(thread).success) throw new Error(`not a thread id: ${thread}`)
  if (!text) throw new Error('no text')
  const message = {
    id: newId('m'),
    thread_id: thread,
    author: 'system' as const,
    kind: 'text' as const,
    text,
    format: 'plain' as const,
    attachments: [],
    via: 'headless' as const,
    created_at: new Date(nowMs).toISOString(),
  }
  return replyFrame(nowMs, message, quiet ? { silent: true } : {})
}

/**
 * Posts a frame from systemRowFrame. Loads bridge.env and the key on EACH call, so a retry after the files appeared or changed
 * uses them. Throws on failure; an error with `code: 'no_relay'` means the relay address is missing or not https (a retry cannot help).
 */
export async function postSystemFrame(
  processEnv: Record<string, string | undefined>,
  frame: SystemFrame,
  fetchFn?: typeof fetch,
): Promise<void> {
  await (await supervisorHttp(processEnv, fetchFn)).post(frame)
}

/** The relay as this supervisor calls it: bridge.env and the key read now. Throws `no_relay` when the address is missing or not https. */
async function supervisorHttp(
  processEnv: Record<string, string | undefined>,
  fetchFn?: typeof fetch,
): Promise<RelayHttp> {
  const env = loadEnv(processEnv)
  const noRelay = (message: string) => Object.assign(new Error(message), { code: 'no_relay' })
  if (!env.relayUrl) throw noRelay('TALOS_APP_RELAY_URL is not set')
  try {
    assertSecureRelayUrl(env.relayUrl)
  } catch (e) {
    throw noRelay((e as Error).message)
  }
  const key = await loadBridgeKey(paths(env.home))
  return new RelayHttp(env.relayUrl, () => key, fetchFn)
}

/** One `POST /bridge/restart` (supervisor/phone-restart.ts). Null when the relay said no: an older one has no such route. */
export async function postHelperRestart(
  processEnv: Record<string, string | undefined>,
  body: HelperRestartReqT,
  fetchFn?: typeof fetch,
): Promise<unknown> {
  const http = await supervisorHttp(processEnv, fetchFn)
  const { method, path } = routes.bridgeRestart
  const res = await http.request(method, path, JSON.stringify(body), { 'content-type': 'application/json' })
  return res.ok ? res.json() : null
}

/**
 * Posts `text` as a system row in `thread` (headless, the relay is the one record: no history row). Throws on failure.
 * `quiet`: no push, and it does not count as unread.
 */
export async function postSystemRow(
  processEnv: Record<string, string | undefined>,
  thread: string,
  text: string,
  o: { quiet?: boolean | undefined; fetchFn?: typeof fetch } = {},
): Promise<string> {
  const frame = systemRowFrame(thread, text, Date.now(), o.quiet)
  await postSystemFrame(processEnv, frame, o.fetchFn)
  return frame.message.id
}
