// Only Main's live bridge can ask to change Main or one of the owner's running SDK threads.
// ../permission-mode.ts owns consent and the request files.

import { spokenBlocksAsk } from '../always-allow.ts'
import { touchThread } from '../context.ts'
import {
  isPermissionMode,
  livePermissionRequest,
  PERMISSION_MODE_LABEL,
  PERMISSION_MODE_TEXT,
  PERMISSION_MODES,
  permissionTarget,
  sdkBypassRefusal,
  threadModeRefusal,
  writePermissionModeRequest,
} from '../permission-mode.ts'
import { ownerHost } from '../platform.ts'
import { ownerAskedQuietly, SETTINGS_LOCKED } from '../trust.ts'
import { fail, ok, str } from './common.ts'
import { NOT_FOR_WORKERS, type ToolRecord } from './define.ts'
import { settleAnswered, snapshotUnanswered } from './send.ts'

const WHY_MAX = 80

const threadPermissionWords =
  'For a running SDK thread the owner names, set target_thread_id. That change lasts until the thread stops. A thread can be on Auto only while Main is on Auto or Bypass all. Auto and Bypass all for a thread always need the owner’s approval.'

export const sdkPermissionWords =
  'Use permission_mode only when the owner asks in their own message. Give the thread they asked in. Main applies the change to its running session. Ask me is sent directly. Auto and Bypass all need a consent card unless the owner asked in that thread and no outside text or lead hand-off has reached Main since. Bypass all turns off permission prompts. Locked settings prevent any change. Wait two minutes between requests. On Auto, a project makes and changes files in its own folder without a card. On Auto and on Ask me, a call that Talos sees only looks at files goes without one. ' +
  threadPermissionWords

export const permissionMode: ToolRecord = {
  name: 'permission_mode',
  group: 'sessions',
  headless: false,
  ...NOT_FOR_WORKERS,
  get description() {
    return `Change Main's permission mode to ${PERMISSION_MODES.map((m) => `${m} (${PERMISSION_MODE_LABEL[m]})`).join(', ')}. Only when the owner asked for it in their own message in thread_id. The Mac app saves it and restarts Main when it has finished what it is doing (the owner can restart it sooner in the menu bar item), and posts to the owner whether the save worked: this session then ends, and the new start waits at the development-channel dialog until the owner confirms it at the Mac. ask is sent at once; auto and bypass are sent at once only when the owner asked in that thread with no outside text (in any thread) and no lead's hand-off since, else the owner gets a card and the answer is "asked the owner". Refused while "Lock Talos settings" is on. At most once in 2 minutes. ${threadPermissionWords}`
  },
  liveOnly: true,
  inputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: [...PERMISSION_MODES], description: 'auto, ask or bypass.' },
      thread_id: { type: 'string', description: 'The thread the owner asked in.' },
      target_thread_id: { type: 'string', description: 'The running SDK thread to change. Omit to change Main.' },
      why: { type: 'string', description: `Why, in a few words (up to ${WHY_MAX} characters). Logged.` },
    },
    required: ['mode', 'thread_id'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    if (ctx.worker) return fail('Only the main session can change the permission mode.')
    if (ctx.mode !== 'live' || ctx.superseded)
      return fail('permission_mode needs the main session; a scheduled or headless job cannot change it.')
    if (!ctx.env.mainSdk && ownerHost() !== 'mac') return fail(PERMISSION_MODE_TEXT.notMac)
    const mode = args.mode
    if (!isPermissionMode(mode)) return fail(`mode must be one of: ${PERMISSION_MODES.join(', ')}`)
    const threadId = str(args.thread_id)
    if (!threadId) return fail('thread_id is required: the thread the owner asked in.')
    ctx.config.refresh()
    if (!ctx.config.thread(threadId) || ctx.config.thread(threadId)?.archived)
      return fail(`Unknown thread "${threadId}". Valid thread ids: ${ctx.config.threadIds().join(', ')}`)
    const target = permissionTarget(ctx, args.target_thread_id)
    if (args.target_thread_id !== undefined && !target)
      return fail('That chat needs its own agent running in the background.')
    // The change may be all Main sends: mark the owner's message seen, and settle it once the change is made (#1809).
    const settles = snapshotUnanswered(ctx, threadId)
    touchThread(ctx, threadId)
    const why = (str(args.why) ?? '').trim().slice(0, WHY_MAX)
    if (ctx.config.config.settings_lock === true) return fail(SETTINGS_LOCKED)
    const refusal = sdkBypassRefusal(ctx, mode, target) ?? threadModeRefusal(ctx, mode, target)
    if (refusal) return fail(refusal)
    // Ask me is never wider than the mode Main has now; the bridge cannot tell what that is, so only it is made without the owner's
    // words. Auto and bypass are made on his own words in the named thread with nothing from outside since, in ANY thread, and no
    // lead's hand-off (the quiet test config_propose uses to open the thread fence: the agent picks the thread, so it cannot be judged
    // on that thread alone), else he is asked on a card.
    if (mode !== 'ask' && (target || spokenBlocksAsk(ctx) || !ownerAskedQuietly(ctx, threadId))) {
      const r = await (ctx.permissionModeConsent?.ask(mode, threadId, target) ??
        Promise.resolve({
          ok: false,
          posted: false,
          text: PERMISSION_MODE_TEXT.cantAsk(PERMISSION_MODE_TEXT.noService),
        }))
      // A card now waiting in the thread (just posted, or already pending) is an answer to the owner's message.
      if (r.posted) settleAnswered(ctx, threadId, settles)
      return fail(r.text)
    }
    const w = writePermissionModeRequest(ctx, mode, target)
    if (!w.ok) return fail(w.text)
    settleAnswered(ctx, threadId, settles)
    ctx.log.info('permission mode requested', { mode, thread: threadId, why })
    return ok(target || ctx.env.mainSdk ? livePermissionRequest(mode, target) : PERMISSION_MODE_TEXT.done(mode))
  },
}
