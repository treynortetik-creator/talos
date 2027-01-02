// `reply` and `attach`: one agent message into a thread, with files and optional voice (spec 4.4).
import { statSync } from 'node:fs'
import { basename } from 'node:path'
import {
  type AttachmentRefT,
  choicesProblem,
  cleanChoice,
  DETAILS_IN_THREAD,
  drivingActive,
  effectiveSessionOpts,
  MESSAGE_CHOICE_MAX_CHARS,
  MESSAGE_CHOICES_MAX,
  type MessageAttachmentT,
  type MessageT,
  newId,
  parentThread,
  projectOf,
  spokenText,
  VOICE_FOLLOW_UP_FAILED_TEXT,
  wantVoiceReply,
} from '@talos-app/protocol'
import { spokenThere } from '../always-allow.ts'
import { detachedCall } from '../call-note.ts'
import type { BridgeContext } from '../context.ts'
import { replyFrame } from '../frames-out.ts'
import { inlineCommandNote } from '../inline-commands.ts'
import { iphoneVideoProblem } from '../iphone-video.ts'
import { confirmHanded, handedIn, mainInboxEmpty } from '../main-inbound.ts'
import { CONFIRMED_NOTE } from '../main-wake.ts'
import { kindFor, mimeFor } from '../media.ts'
import { say } from '../owner-words.ts'
import { sendRecorded } from '../recorded-send.ts'
import { VOICE_ONE_SHOT_WAIT_MS, VOICE_REFUSAL_WAIT_MS } from '../speak/service.ts'
import { closedToSend } from '../supervisor/project-start.ts'
import { assertFrameFits, REPLY_QUEUED_AFTER_MS } from '../transport.ts'
import { synthesize, type TtsResult } from '../tts.ts'
import { hubVoice } from '../worker/hub-files.ts'
import { ALWAYS_LOAD, fail, needStr, ok, postThreadArg, str, ToolError, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'

const MAX_FILES = 10
/** Files of one reply on their way at once: fewer than the 4 the relay takes from one address. */
const MAX_TOGETHER = 3
/** And their size in all. Together they share the line but each keeps its own time limit, so a bigger file goes alone. */
const MAX_TOGETHER_BYTES = 8 * 1024 * 1024

/** What `checkUploadable` needs to know about a thread session: it is one, and the folder its lead marker sits in. */
export function workerOpts(ctx: BridgeContext) {
  return ctx.worker ? senderFor(ctx, ctx.worker.thread) : { worker: false }
}

/** The same, for the thread whose session the live bridge is sending for (hub/worker-files.ts): from the bridge's own config. */
export function senderFor(ctx: Pick<BridgeContext, 'config' | 'env'>, thread: string) {
  // the EFFECTIVE folder: a sub-thread with none (or sharing its parent's) works in its parent's, so a lead's marker there binds it
  const cwd = effectiveSessionOpts(ctx.config.config, thread).cwd
  // a sub-thread is bound by its parent lead's markers as well as its own folder's (it may keep a folder outside the parent's)
  const parentCwd = parentThread(ctx.config.config, thread)?.session_opts?.cwd
  const project = projectOf(ctx.config.config.threads.find((t) => t.id === thread))
  return {
    worker: true,
    thread,
    ...(project && !project.agentFolder ? { closed: closedToSend(ctx.env.userHome, ctx.env.claudeConfigDir) } : {}),
    ...(cwd ? { leadCwd: cwd } : {}),
    ...(parentCwd ? { leadParentCwd: parentCwd } : {}),
  }
}

/** Throws when the list is too long or a path cannot be uploaded; uploads nothing. The sizes, a page's as the most: its pictures go into it. */
function checkAll(ctx: BridgeContext, paths: string[]): number[] {
  if (paths.length > MAX_FILES) throw new ToolError(`at most ${MAX_FILES} files per message`)
  // validate everything first so a bad third path does not leave two orphan uploads
  return paths.map((p) => {
    const { realPath, size } = ctx.media.checkUploadable(p, workerOpts(ctx))
    return mimeFor(realPath) === 'text/html' ? MAX_TOGETHER_BYTES : size
  })
}

/** Without a relay no file can go into the chat: the agent hears what works instead, before anything goes out. */
function noFilesHere(ctx: BridgeContext, paths: string[]): void {
  if (!ctx.env || ctx.env.relayUrl || paths.length === 0) return
  checkAll(ctx, paths) // a file that may not be sent gets its own no, not a way around it
  throw new ToolError(
    `Nothing was sent: this chat can't carry files. Save the file in a folder the owner can find, like Documents or Downloads, and tell them its name and the folder in a plain message${say(
      {
        mac: ', with a link to it: [Report.pdf](file:///the/full/path/Report.pdf). A click on the link shows the file in Finder',
        linux: '',
      },
    )}.`,
  )
}

export async function uploadAll(
  ctx: BridgeContext,
  paths: string[],
  thumbnails = false,
): Promise<MessageAttachmentT[]> {
  noFilesHere(ctx, paths)
  const sizes = checkAll(ctx, paths)
  const upload = (p: string) => ctx.media.upload(p, { sender: workerOpts(ctx), thumbnail: thumbnails })
  const out: MessageAttachmentT[] = []
  while (out.length < paths.length) {
    let end = out.length
    let bytes = 0
    do bytes += sizes[end++] ?? 0
    while (end < paths.length && end - out.length < MAX_TOGETHER && bytes + (sizes[end] ?? 0) <= MAX_TOGETHER_BYTES)
    const batch = paths.slice(out.length, end)
    if (batch.length === 1) {
      out.push(await upload(batch[0] as string))
      continue
    }
    // one that failed beside others (a slow line) gets the line to itself once; its error then is the reply's
    for (const [i, r] of (await Promise.allSettled(batch.map(upload))).entries())
      out.push(r.status === 'fulfilled' ? r.value : await upload(batch[i] as string))
  }
  return out
}

/** The videos an agent was told about, newest last, as `path|size|time`: shared by every session, kept over a restart. */
const VIDEOS_TOLD = 'videos_told'
const VIDEOS_TOLD_MAX = 50

/**
 * Throws, once for each file, when an iPhone cannot play a video in `paths`: the agent hears why and how to make a copy before
 * anything goes out. Asked again with the same file, it goes. So it does when it cannot be judged, or the telling not be noted.
 */
function holdForIphone(ctx: BridgeContext, paths: string[]): void {
  const held: string[] = []
  const lines: string[] = []
  try {
    const told = JSON.parse(ctx.store.kvGet(VIDEOS_TOLD) ?? '[]') as string[]
    for (const p of paths) {
      const { realPath, size } = ctx.media.checkUploadable(p, workerOpts(ctx))
      if (kindFor(mimeFor(realPath)) !== 'video') continue
      const key = `${realPath}|${size}|${statSync(realPath).mtimeMs}`
      const problem = [...told, ...held].includes(key) ? null : iphoneVideoProblem(realPath, size)
      if (!problem) continue
      held.push(key)
      lines.push(`An iPhone can't play ${basename(p)}: ${problem.why}. Make a copy with: ${problem.fix}`)
    }
    if (held.length) ctx.store.kvSet(VIDEOS_TOLD, JSON.stringify([...told, ...held].slice(-VIDEOS_TOLD_MAX)))
  } catch (e) {
    ctx.log.warn('video not checked for an iPhone', { error: (e as Error).message })
    return
  }
  if (held.length)
    throw new ToolError(
      `Nothing was sent yet. ${lines.join('\n')}\nThen send the copy instead, or repeat this call unchanged to send the file as it is.`,
    )
}

declare const snapshotBrand: unique symbol
/** The owner messages waiting in a thread when a tool call started. Only `snapshotUnanswered` makes one. */
export type UnansweredSnapshot = ReadonlySet<string> & { readonly [snapshotBrand]: true }

/** Main's inbox rows that go with a snapshot (main-inbound.ts `handedIn`). */
const handed = new WeakMap<UnansweredSnapshot, number[]>()

/**
 * Call this at the top of a tool handler, before its first await (an upload, a POST, audio, a hub call). A post settles only
 * the messages in the snapshot, so one the owner sends while the tool waits stays waiting for its answer. A tool cannot skip
 * it: `deliverAgentMessage` takes `settles`, a snapshot from here or `false`, and the type allows nothing else.
 */
export function snapshotUnanswered(ctx: BridgeContext, threadId: string): UnansweredSnapshot {
  const settles = ctx.seen.unansweredIds(threadId) as unknown as UnansweredSnapshot
  const rows = handedIn(ctx, threadId)
  if (rows.length) handed.set(settles, rows)
  return settles
}

/** After `seen.answered`: the answer also confirms what SDK Main was handed for it, so Main needs no call with `ack_batch`. */
export function confirmAnswered(ctx: BridgeContext, settles: UnansweredSnapshot): void {
  const rows = handed.get(settles)
  if (rows) confirmHanded(ctx, rows)
}

/** For the tool result, when this answer confirmed messages and nothing else waits. */
export const confirmedNote = (ctx: BridgeContext, settles: UnansweredSnapshot): string[] =>
  handed.has(settles) && mainInboxEmpty(ctx) ? [CONFIRMED_NOTE] : []

/**
 * Settle the saved pending ids once a card or change has been accepted. The saved list is a raw store write that can throw
 * (the history file busy or read-only); the action already happened, so a failure here is logged, never returned as a tool
 * error (the agent would retry and post a second card). A read failure inside `answered` finds nothing and settles nothing.
 */
export function settleAnswered(ctx: BridgeContext, threadId: string, settles: UnansweredSnapshot): void {
  try {
    ctx.seen.answered(threadId, settles)
    confirmAnswered(ctx, settles)
  } catch (e) {
    ctx.log.warn('answer receipt not saved', { error: (e as Error).message })
  }
}

/**
 * Sends the message and records it. Returns the status text for the tool result. `extra.settles` is required: the snapshot of
 * messages this post answers, or `false` when it answers nothing (a voice follow-up, whose text already did).
 * `queuedAfterMs`: see `Transport.sendDurable`.
 */
export async function deliverAgentMessage(
  ctx: BridgeContext,
  message: MessageT,
  { queuedAfterMs, ...extra }: { silent?: boolean; settles: UnansweredSnapshot | false; queuedAfterMs?: number },
): Promise<string> {
  return deliverAgentFrame(ctx, replyFrame(ctx.clock.now(), message, extra), extra.settles, queuedAfterMs)
}

/** A retry can keep the original reply, including its frame id (the relay's deduplication key). */
export async function deliverAgentFrame(
  ctx: BridgeContext,
  frame: ReturnType<typeof replyFrame>,
  settles: UnansweredSnapshot | false,
  queuedAfterMs?: number,
): Promise<string> {
  const { message } = frame
  assertFrameFits(frame) // before the local history takes a message that could never be delivered
  // nothing of the live text follows the real message (#1720); a voice follow-up may arrive while the next reply is being written
  if (settles) ctx.session?.noteReplySent(message.thread_id)
  const r = await sendRecorded(ctx, frame, undefined, queuedAfterMs)
  ctx.speak?.madeAhead?.(message) // the audio for Listen, before anyone asks (speak/service.ts; only a voice that costs nothing)
  // D39: only a post in the thread settles what the owner sent; a read or a status line does not. A voice follow-up settles nothing: its
  // text went out first and settled what came before it; whatever the owner sent since is still waiting for an answer.
  // The post is on its way: a full disk that keeps this from being saved must not read as a failed send, or it is posted twice.
  try {
    if (r.state === 'acked' && r.seq !== undefined) ctx.store.setSeq(message.id, r.seq)
    if (settles) {
      ctx.seen.answered(message.thread_id, settles, message.reply_to)
      confirmAnswered(ctx, settles)
    }
  } catch (e) {
    ctx.log.warn('answer receipt not saved', { error: (e as Error).message })
  }
  if (r.state === 'acked') return `sent (id: ${message.id})`
  return ctx.store.getMessage(message.id)
    ? `queued (id: ${message.id}): saved, not delivered yet. It goes out by itself, so do not send it again. You will be told if it cannot be delivered.`
    : `queued (id: ${message.id}): not delivered yet, and not saved because the disk is full. It goes out by itself unless Talos restarts first, so do not send it again now.`
}

const filesFrom = (v: unknown): string[] => {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    throw new ToolError('files must be an array of absolute paths')
  return v as string[]
}

/** The reply's `choices`, cleaned (trimmed), or undefined when none were given. Anything unusable is an error in plain words. */
function choicesFrom(v: unknown): string[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    throw new ToolError('choices must be a list of short texts')
  const cleaned = v.map((x) => cleanChoice(x))
  if (cleaned.some((x) => x === null)) {
    throw new ToolError(
      `each choice must be one line of 1 to ${MESSAGE_CHOICE_MAX_CHARS} characters, with no hidden characters`,
    )
  }
  const choices = cleaned as string[]
  const problem = choicesProblem(choices)
  if (problem) throw new ToolError(problem)
  return choices
}

const FILE_WORDS =
  'A file goes in `files` (absolute paths, up to 10, 50 MB each), also HTML with its styles or pictures beside it; a report or other HTML in one piece in `publish_page`.'

export const reply: ToolRecord = {
  name: 'reply',
  _meta: ALWAYS_LOAD,
  group: 'core',
  headless: true,
  ...OWN_THREAD,
  instructions: say({
    // the button that runs a block in Terminal is the Mac app's, for an agent on that Mac (docs/TERMINAL-PANE.md)
    mac: `${FILE_WORDS}\n\nRun what you can yourself. When only the owner can run a command (a sign-in, for example), put it alone in a \`\`\`bash block, without a prompt sign, and say in words what it does: the Mac app shows a button there that runs it in Terminal with one click.`,
    linux: FILE_WORDS,
  }),
  told: ['main', 'worker'],
  description:
    'Send a message to the owner in a thread. Pass thread_id back unchanged from the notification. Optional: files (absolute paths; an .html file shows as a page card), voice_text (the spoken version, made into audio), silent (no push).',
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      text: {
        type: 'string',
        description:
          "Markdown; tables and ```mermaid diagrams are drawn. Link Talos's own pages: [Settings](/settings), [Taxes](/t/taxes), /schedules, /files, /memory.",
      },
      reply_to: { type: 'string', description: 'message_id being answered' },
      files: {
        type: 'array',
        items: { type: 'string' },
        maxItems: MAX_FILES,
        description:
          'Absolute paths, 50 MB each at most. An .html file shows as a page card the owner can open. When a web search finds pictures that help, save up to three of the best and send them with the answer, with links to their sources in the text.',
      },
      format: { type: 'string', enum: ['markdown', 'plain'], description: 'Default markdown.' },
      voice_text: {
        type: 'string',
        description: say({
          mac: 'Spoken version, up to 1500 characters, made into audio and sent just after the text, even with spoken replies off.',
          linux:
            'Spoken version, up to 1500 characters, made into audio and sent just after the text. Needs a voice set up on this computer; works with spoken replies off.',
        }),
      },
      silent: { type: 'boolean' },
      choices: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MESSAGE_CHOICES_MAX,
        description:
          'Only when the text ends in a question the owner can answer in a word: 1 to 4 short answers, e.g. ["Yes","No"]. Plain text only: no emoji modifiers or invisible characters. The app shows them as buttons, plus Other.',
      },
    },
    required: ['text'],
  },
  async handler(ctx, args) {
    try {
      const threadId = postThreadArg(ctx, args)
      // before the first await: a message the owner sends while files upload is not answered by this reply
      const settles = snapshotUnanswered(ctx, threadId)
      const choices = choicesFrom(args.choices)
      const text = needStr(args, 'text', 32_000)
      const voiceText = str(args.voice_text)
      if (voiceText && voiceText.length > 1500) throw new ToolError('voice_text is over 1500 characters')
      const cfg = ctx.config.config
      const now = ctx.clock.now()
      // Driving mode speaks every reply. In it and outside it the TEXT goes out first, the voice follows.
      const driving = drivingActive(cfg, now)
      // `voice_text` always makes audio when a TTS command is set up; the owner's setting (or driving mode) only adds voice to a
      // reply that carries none. When no audio can be made, say so in the result, so the agent can send an audio file instead of
      // thinking it spoke.
      const wantVoice = (Boolean(voiceText) || wantVoiceReply(cfg, now)) && !spokenThere(ctx, threadId)
      const spoken = wantVoice ? (spokenText(text, voiceText) ?? DETAILS_IN_THREAD) : ''
      const files = filesFrom(args.files)
      noFilesHere(ctx, files)
      holdForIphone(ctx, files)
      const pictures = files.length > 1 && files.every((path) => kindFor(mimeFor(path)) === 'image')
      const attachments = await uploadAll(ctx, files, pictures)
      // the thread may have been archived while the files uploaded (issue 1988)
      postThreadArg(ctx, args)
      const replyTo = str(args.reply_to)
      const message: MessageT = {
        id: newId('m'),
        thread_id: threadId,
        author: 'agent',
        kind: 'text',
        text,
        format: args.format === 'plain' ? 'plain' : 'markdown',
        ...(replyTo && /^m_[0-9A-HJKMNP-TV-Z]{26}$/.test(replyTo) ? { reply_to: replyTo } : {}),
        ...(choices ? { choices } : {}),
        attachments,
        via: ctx.mode === 'live' ? 'app' : 'headless',
        created_at: new Date(ctx.clock.now()).toISOString(),
      }
      const status = await deliverAgentMessage(ctx, message, {
        settles,
        queuedAfterMs: REPLY_QUEUED_AFTER_MS,
        ...(args.silent === true ? { silent: true } : {}),
      })
      // the text is out: the audio holds neither it nor, but for a moment, this tool call
      let noVoice = ''
      const failing = wantVoice && !driving && voiceFailedLast(ctx)
      if (wantVoice && driving) void sendVoiceFollowUp(ctx, message, spoken)
      else if (wantVoice) noVoice = await speakAfterText(ctx, message, spoken, Boolean(voiceText))
      // after the send, so a failed one never carries it; the message itself is not touched
      const inline = inlineCommandNote(text)
      const notes = [
        ...(noVoice && voiceText
          ? [`voice_text made no audio: ${noVoice}. Send an audio file in files if he needs one.`]
          : noVoice && failing
            ? [
                `No spoken version was made: ${noVoice}. It failed last time too; the owner was told only the first time.`,
              ]
            : failing
              ? [
                  // kit/hooks/hands-free.py looks for "voice_text made no audio"
                  `${voiceText ? 'The last voice_text made no audio' : 'The last spoken version failed'}; the owner was told only the first time. This one is being made now${voiceText ? '. Send an audio file in files if he must hear it' : ''}.`,
                ]
              : []),
        ...(inline ? [inline] : []),
        ...confirmedNote(ctx, settles),
      ]
      return ok(notes.length ? `${status}\n${notes.join('\n')}` : status)
    } catch (e) {
      ctx.session?.noteReplyRefused(str(args.thread_id) ?? str(args.chat_id)) // the text that was being written will not become a message (#1720)
      return fail((e as Error).message)
    }
  },
}

/** `reply` for Main on the SDK, and its threads, while a turn may end at its last reply (supervisor/main-last-reply.ts, which reads `last` from the call). */
export const replyWithLast: ToolRecord = {
  ...reply,
  inputSchema: {
    ...reply.inputSchema,
    properties: {
      ...reply.inputSchema.properties,
      last: {
        type: 'boolean',
        description:
          'true means that nothing at all comes after this reply: no tool, no check, no memory note, no other message. Your turn ends right there, so do all of that first. Leave it out for "I\'m on it", for a first part, and whenever you are not sure.',
      },
    },
  },
}

export type VoiceResult = { ok: true; ref: AttachmentRefT } | { ok: false; reason: string }
const LATE = Symbol('voice audio not ready in time')

/**
 * Starts the audio for a text that has gone out, and answers why there is none when that is known at once (no voice set up), so the
 * agent hears it. Else '' and the audio follows as its own silent message, which the app draws in the text's own row; when it fails,
 * the owner is told once and the agent with its next reply. For a `voice_text` (`asked`) it stays a moment: a quick failure is named in
 * this very answer, which kit/hooks/hands-free.py reads.
 * A one-shot command (`talos-app post`) ends with its call, so it stays for the audio, for a limited time. Never rejects: the text is
 * out, and a failed tool call would have the agent send it again.
 */
async function speakAfterText(ctx: BridgeContext, message: MessageT, spoken: string, asked: boolean): Promise<string> {
  const kept = !!ctx.store.getMessage(message.id)
  const oneShot = ctx.mode !== 'live' && !ctx.worker
  const noneHere = !oneShot && ctx.speak?.engine?.() === null
  if (noneHere && !ctx.worker) return 'no TTS command configured'
  if (!oneShot && !noneHere && !asked) {
    void detachedCall(() => deliverVoiceFollowUp(ctx, message, voiceAttachment(ctx, spoken)))
    return ''
  }
  const voiceP = detachedCall(() => voiceAttachment(ctx, spoken))
  let handle: unknown
  const cutoff = new Promise<typeof LATE>((resolve) => {
    handle = ctx.clock.setTimeout(() => resolve(LATE), oneShot ? VOICE_ONE_SHOT_WAIT_MS : VOICE_REFUSAL_WAIT_MS)
  })
  const got = await Promise.race([voiceP, cutoff])
  ctx.clock.clearTimeout(handle)
  if (got !== LATE && !got.ok) {
    ctx.log.info('voice reply skipped', { reason: got.reason })
    return got.reason
  }
  const sent = detachedCall(() => deliverVoiceFollowUp(ctx, message, voiceP, false, kept))
  if (got !== LATE && oneShot) await sent
  return ''
}

/** The audio for `spoken`, made and uploaded. Never rejects: every failure is a reason. */
export async function voiceAttachment(ctx: BridgeContext, spoken: string): Promise<VoiceResult> {
  // a thread session holds no key and makes no audio of its own: the main bridge does, and uploads it (hub/worker-files.ts)
  if (ctx.worker?.hub) return hubVoice(ctx.worker.hub, spoken)
  const id = newId('m').slice(2)
  let tts: TtsResult
  try {
    tts = ctx.speak ? await ctx.speak.synthesizeForReply(spoken, id) : await synthesize(ctx.env, ctx.paths, spoken, id)
  } catch (e) {
    ctx.log.warn('voice audio not made', { error: (e as Error).message })
    return { ok: false, reason: 'text to speech failed' }
  }
  if (!tts.ok) return { ok: false, reason: tts.reason }
  try {
    const ref = await ctx.media.upload(tts.path, {
      role: 'voice_reply',
      name: `reply.${tts.ext}`,
      mime: tts.mime,
      kind: 'audio',
    })
    return { ok: true, ref }
  } catch (e) {
    ctx.log.warn('voice audio not uploaded', { error: (e as Error).message })
    return { ok: false, reason: 'upload failed' }
  }
}

/**
 * The spoken follow-up, driving mode's and every other reply's: its own message, `reply_to` the text it reads, with a `voice_reply`
 * attachment. The audio or its failure notice is silent so a spoken reply only pushes once.
 */
export const sendVoiceFollowUp = (ctx: BridgeContext, replyTo: MessageT, spoken: string): Promise<void> =>
  detachedCall(() => deliverVoiceFollowUp(ctx, replyTo, voiceAttachment(ctx, spoken), true))

/** Set while the last spoken version failed and the owner was told; shared by every session, kept over a restart. */
const VOICE_FAILED_TOLD = 'voice_failed_told'

/** Whether the last spoken version failed. Unreadable: no. */
function voiceFailedLast(ctx: BridgeContext): boolean {
  try {
    return ctx.store.kvGet(VOICE_FAILED_TOLD) === '1'
  } catch {
    return false
  }
}

/** Notes whether the owner knows that the voice is broken; true when he did before. Unreadable or unwritable: he is told (again). */
function noteVoiceFailed(ctx: BridgeContext, failed: boolean): boolean {
  try {
    const told = ctx.store.kvGet(VOICE_FAILED_TOLD) === '1'
    if (told !== failed) ctx.store.kvSet(VOICE_FAILED_TOLD, failed ? '1' : '0')
    return told
  } catch (e) {
    ctx.log.warn('voice failure note not saved', { error: (e as Error).message })
    return false
  }
}

/**
 * The audio that comes after its text, or a notice that the spoken version could not be delivered. The notice comes once, and again
 * only after audio has worked in between. `everyTime`: driving mode, where the app reads the reply itself on each notice.
 * `kept`: the text got into the history. On a full disk it did not, and its audio still follows.
 */
export async function deliverVoiceFollowUp(
  ctx: BridgeContext,
  replyTo: MessageT,
  voiceP: Promise<VoiceResult>,
  everyTime = false,
  kept = !!ctx.store.getMessage(replyTo.id),
): Promise<void> {
  const post = (content: Pick<MessageT, 'kind' | 'text' | 'attachments'>) =>
    deliverAgentMessage(
      ctx,
      {
        id: newId('m'),
        thread_id: replyTo.thread_id,
        author: 'agent',
        format: 'plain',
        reply_to: replyTo.id,
        via: replyTo.via,
        created_at: new Date(ctx.clock.now()).toISOString(),
        ...content,
      },
      { silent: true, settles: false },
    )
  try {
    const voice = await voiceP
    if (kept && !ctx.store.getMessage(replyTo.id)) return // its text was refused after it was called queued (outbox-drop.ts)
    if (voice.ok) {
      await post({ kind: 'file', attachments: [voice.ref] })
      noteVoiceFailed(ctx, false)
      return
    }
    ctx.log.info('voice follow-up skipped', { reason: voice.reason })
  } catch (e) {
    ctx.log.warn('voice follow-up failed', { error: (e as Error).message })
  }
  if (noteVoiceFailed(ctx, true) && !everyTime) return
  try {
    await post({
      kind: 'text',
      text: VOICE_FOLLOW_UP_FAILED_TEXT,
      attachments: [],
    })
  } catch (e) {
    noteVoiceFailed(ctx, false) // he was not told
    ctx.log.warn('voice follow-up notice failed', { error: (e as Error).message })
  }
}

export const attach: ToolRecord = {
  name: 'attach',
  group: 'core',
  headless: true,
  ...OWN_THREAD,
  description: 'Send one file into a thread. An .html file becomes a page card the owner can open in the app.',
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      path: { type: 'string', description: 'Absolute path, 50 MB at most.' },
      caption: { type: 'string' },
      title: { type: 'string', description: 'Display name for the file or page.' },
    },
    required: ['path'],
  },
  async handler(ctx, args) {
    try {
      const threadId = postThreadArg(ctx, args)
      // before the first await: a message the owner sends while the file uploads is not answered by this send
      const settles = snapshotUnanswered(ctx, threadId)
      const path = needStr(args, 'path')
      const caption = str(args.caption)
      if (caption && caption.length > 32_000) throw new ToolError('caption is too long')
      ctx.media.checkUploadable(path, workerOpts(ctx))
      noFilesHere(ctx, [path])
      holdForIphone(ctx, [path])
      const title = str(args.title)
      const ref = await ctx.media.upload(path, { sender: workerOpts(ctx), ...(title ? { name: title } : {}) })
      // the thread may have been archived while the file uploaded
      postThreadArg(ctx, args)
      const message: MessageT = {
        id: newId('m'),
        thread_id: threadId,
        author: 'agent',
        kind: 'file',
        ...(caption ? { text: caption } : {}),
        format: 'markdown',
        attachments: [{ ...ref, kind: kindFor(ref.mime) }],
        via: ctx.mode === 'live' ? 'app' : 'headless',
        created_at: new Date(ctx.clock.now()).toISOString(),
      }
      return ok(await deliverAgentMessage(ctx, message, { settles, queuedAfterMs: REPLY_QUEUED_AFTER_MS }))
    } catch (e) {
      return fail((e as Error).message)
    }
  },
}
