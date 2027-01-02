// Connects a detected shell to the running app: tells it the page is ready, mirrors the Needs-you count and the thread
// list, and handles what the shell sends (compose, navigate, enroll_code). Every handler validates again where it matters.

import {
  WEB_FEATURE_ANOTHER_SERVER,
  WEB_FEATURE_CAPTURE_DROP,
  WEB_FEATURE_MAC_SETTINGS,
  WEB_FEATURE_NETWORK_ASK,
  WEB_FEATURE_PHONE_QUESTION,
} from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import { setCompanionReplies } from '../../lib/native/companionReplies.ts'
import { folderDropped } from '../../lib/native/folderDrop.ts'
import { folderPicked } from '../../lib/native/folderPick.ts'
import { pairCodeArrived } from '../../lib/native/newPairCode.ts'
import { setMacNotifyPermission } from '../../lib/native/notifyPermission.ts'
import type { Shell } from '../../lib/native/shell.ts'
import { openPath } from '../../lib/openPath.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import type { Storage } from '../../lib/storage.ts'
import { isEditable } from '../../ui/frameFocusGuard.ts'
import { useSession } from '../auth/session.ts'
import { keepCarried } from '../composer/composerStore.ts'
import { takeMacAgentNow } from '../settings/thismac/agentNow.ts'
import { macSettingsHere } from '../settings/thismac/available.ts'
import { takeMacResult, takeMacSettings } from '../settings/thismac/store.ts'
import { useTerminalSessions } from '../terminal/sessions.ts'
import { setRunResult, useRunResults } from '../threads/runResults.ts'
import { handleCaptureDrop } from './capture.ts'
import { lastReplyText, startCompanionFeed } from './companion.ts'
import { startNativeNotify } from './notify.ts'
import { serverDrafts } from './serverDrafts.ts'
import { shellReadySent } from './shellReady.ts'

export const NATIVE_FEATURES = [
  'notify',
  'badge',
  'open_external',
  'compose',
  'navigate',
  'enroll_code',
  'companion/1',
  'terminal-tabs/1',
  WEB_FEATURE_CAPTURE_DROP,
] as const

/** The longest name the `threads` message carries (NativeThreads): a longer one would make the shell drop the whole list. */
const SHELL_NAME_MAX = 80

/** A thread's real name for the Mac shell: control characters out, ends trimmed, cut to 80 UTF-16 units on a character boundary; blank = "A thread". */
export function shellThreadName(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  const clean = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
  let out = ''
  for (const ch of clean) {
    if (out.length + ch.length > SHELL_NAME_MAX) break
    out += ch
  }
  out = out.trim()
  return out || 'A thread'
}

/** The Mac's web view goes back a page on Backspace when nothing else takes the key, and forward with Shift. Only Back does that. */
function keepPage(e: KeyboardEvent) {
  const el = e.composedPath()[0] as HTMLInputElement
  if (e.key === 'Backspace' && !(isEditable(el) && !el.readOnly)) e.preventDefault()
}

type Nav = (path: string) => void
type Opts = { nav?: Nav; goto?: (url: string) => void; storage?: Storage }
export function attachShell(shell: Shell, client: TalosClient, opts: Opts = {}) {
  const { bridge } = shell
  const nav = opts.nav ?? openPath
  const goto = opts.goto ?? ((url) => location.assign(url))
  const signedIn = () => useSession.getState().status === 'authed' && client.store.getState().devicePinned

  bridge.setHandlers({
    // no sign-in needed: these only fill in rows this page asked for, and hold no message or name
    mac_settings(m) {
      takeMacSettings(m.rev, m.rows)
    },
    mac_settings_result(m) {
      takeMacResult(m.req, m.reason)
    },
    mac_agent_now(m) {
      takeMacAgentNow(m.stopped, m.height, m.network, m.offers_another_server, m.asks_about_phone)
    },
    compose(m) {
      // Only a signed-in, pinned page sends; a shell cannot make a message appear before the Mac trusts this device.
      // Throwing makes `receive` answer false, which is how the Mac app's quick compose learns the message was NOT taken
      // and keeps the owner's text. The answer is the returned promise: true only once the message is signed and stored,
      // false if that failed (device key, storage write, a sign-out in between), so the owner's words are never cleared
      // for a message that is not saved.
      if (!signedIn()) throw new Error('not signed in')
      const text = m.text.trim()
      if (!text) throw new Error('empty message')
      if (m.draft) {
        if (!opts.storage) throw new Error('nowhere to keep a draft')
        return keepCarried(opts.storage, m.thread_id, m.text)
      }
      const id = m.client_msg_id ? { sameId: m.client_msg_id } : {}
      return client.sendMessage({ threadId: m.thread_id, text, ...id }).then(() => {})
    },
    navigate(m) {
      // the Mac app sends "/" to show what is waiting ("Show me", "+N more"); a start of the app is a page load, not this
      nav(m.path === '/' ? '/?bell=1' : m.path)
    },
    companion_reply_request(m) {
      // Refused (receive answers false) when not signed in, like compose: the words of a reply never reach a shell that
      // has no session. The answer carries the request id back so the shell can tell a late answer from the current one.
      if (!signedIn()) throw new Error('not signed in')
      const r = lastReplyText(client.store.getState().messages, m.thread_id)
      bridge.send({ type: 'companion_reply', req: m.req, thread_id: m.thread_id, text: r.text, truncated: r.truncated })
    },
    companion_replies(m) {
      setCompanionReplies(m.on, m.shown, m.epoch)
    },
    notify_permission(m) {
      setMacNotifyPermission(m.state)
    },
    terminal_sessions(m) {
      // Names of threads: only a signed-in page keeps them (like compose, a shell cannot fill the store before sign-in).
      if (!signedIn()) throw new Error('not signed in')
      useTerminalSessions.getState().setItems(m.items)
    },
    terminal_resume_result(m) {
      if (!signedIn()) throw new Error('not signed in')
      useTerminalSessions.getState().setResume(m.thread_id, m.outcome)
    },
    run_result(m) {
      if (!signedIn()) throw new Error('not signed in')
      setRunResult(m.client_msg_id, { ok: m.ok, ...(m.reason ? { reason: m.reason } : {}) })
    },
    terminal_select(m) {
      if (!signedIn()) throw new Error('not signed in')
      useTerminalSessions.getState().requestSelect(m.session)
    },
    folder_picked(m) {
      // no sign-in needed: it only answers a request this page made, and the path still goes through the checked patch
      folderPicked(m.req, m.path, m.why)
    },
    folder_dropped(m) {
      // like folder_picked: it only answers a request this page made
      folderDropped(
        m.req,
        m.name !== null && m.drop !== undefined
          ? { name: m.name, drop: m.drop }
          : { name: null, ...(m.why ? { why: m.why } : {}) },
      )
    },
    capture_drop(m) {
      // Always answered (capture_ack), never thrown: the Mac app needs the reason to tell the owner, and drops the image.
      return handleCaptureDrop(m, { client, signedIn, nav, send: (a) => bridge.send(a) })
    },
    enroll_code(m) {
      // The code goes into the fragment like a pasted setup link; EnrollPage reads it from there.
      // The answer to a press on another page (sign-in) opens it without a load, which would forget the press.
      const asked = pairCodeArrived(m.code) && location.pathname !== '/enroll'
      ;(asked ? nav : goto)(`/enroll#${m.code}`)
    },
  })

  // listed only where Settings draws the This Mac group: an app that hears nothing shows its own page for those rows
  const features = [
    ...NATIVE_FEATURES,
    ...(macSettingsHere(shell)
      ? [WEB_FEATURE_MAC_SETTINGS, WEB_FEATURE_NETWORK_ASK, WEB_FEATURE_ANOTHER_SERVER, WEB_FEATURE_PHONE_QUESTION]
      : []),
  ]
  if (opts.storage) shell.drafts = serverDrafts(client, opts.storage, signedIn)
  let lastSigned: boolean | null = null
  let lastConnected = false
  let lastHidden = false
  const ready = () => {
    const now = signedIn()
    const s = client.store.getState()
    const connected = !!(now && shell.drafts && s.connection === 'online' && s.readySeq && s.config && !s.catchingUp)
    const hidden = shell.kind === 'desktop' && usePrivateDetailsHidden.getState()
    if (now === lastSigned && connected === lastConnected && hidden === lastHidden) return
    lastHidden = hidden
    lastConnected = connected
    lastSigned = now
    bridge.send({
      type: 'ready',
      shell_api: 1,
      features: [...features, ...(connected ? ['server-drafts/1'] : []), ...(hidden ? ['hide-private-details/1'] : [])],
      signed_in: now,
    })
    shellReadySent()
  }

  let lastBadge = -1
  let lastThreads = ''
  const badge = (count: number) => {
    if (count === lastBadge) return
    lastBadge = count
    bridge.send({ type: 'badge', count })
  }
  // The shell hears about threads and the Needs-you count only while a session is signed in: after sign-out, or before
  // sign-in, it is told there are none (a cached store must not leak names or counts to the shell).
  const mirror = () => {
    ready()
    const st = client.store.getState()
    const live = useSession.getState().status === 'authed'
    // signed out is said at once; signed in, the feed below sends the page's own count
    if (!live) badge(0)
    // The shell is the owner's own Mac app: the quick-compose picker and the companion's rows need the real names to be of
    // any use. `show_thread_names` is not applied here; it governs notifications (browser and phone), which the Mac shell
    // builds from fixed phrases and never from this list.
    const items = live
      ? st.threads
          .filter((t) => !t.archived && t.kind !== 'system')
          .map((t) => ({ id: t.id, name: shellThreadName(t.name) }))
          .slice(0, 100)
      : []
    if (!live) {
      const t = useTerminalSessions.getState()
      if (t.items !== null || Object.keys(t.resume).length > 0 || t.selectRequest !== null) t.reset()
      if (Object.keys(useRunResults.getState().byId).length > 0) useRunResults.getState().reset()
    }
    const key = JSON.stringify(items)
    if (key !== lastThreads) {
      lastThreads = key
      bridge.send({ type: 'threads', items })
    }
  }
  mirror()
  const offPrivacy = usePrivateDetailsHidden.subscribe(mirror)
  const offSession = useSession.subscribe(mirror)
  const offStore = client.store.subscribe(mirror)
  const offNotify = startNativeNotify(client, bridge)
  const feed = startCompanionFeed(client, bridge, { onNeedsYou: badge })
  const page = typeof window === 'undefined' ? null : window // none in the node tests, as notify.ts allows for
  page?.addEventListener('keydown', keepPage)
  return () => {
    page?.removeEventListener('keydown', keepPage)
    setCompanionReplies(false) // a detached shell is a lost shell
    delete shell.drafts
    feed.stop()
    offPrivacy()
    offSession()
    offStore()
    offNotify()
  }
}
