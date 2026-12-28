// The one question a new person gets, in their main chat: how they want to start. The bridge posts it itself, from a FIXED text, so it is
// there at once and also when Claude is signed out; the app shows it as a screen (packages/protocol/src/first-start.ts). The agent gets a
// fixed note about it: what was asked, and how to go on from each answer. Closing it answers too, and the agent then greets them.
//
// How it is asked for: the Mac app writes `$TALOS_APP_HOME/onboarding/hello.json` (the same kind of local request file as
// `auto-update/check-now.json`, the other way round): `{"v":1,"action":"hello","phone":"connected"|"not_connected","ts":<ISO>}`. There is
// no network route and no frame for it: nothing from the relay, a page, the web app, a peer or a client message can reach this, and
// the file can choose only between the fixed templates below, never any text. The file is trusted only for what it is: a real file (not a
// link) this user owns, that nobody else can write, small, one known shape with no other keys, and recent.
//
// The Mac app asks at the end of its setup. A Mac set up without that app gets the same greeting when its first device is paired
// (enrollment.ts), and so does one whose setup window was closed before the end, once a device is pinned.
//
// What it is not: the owner's words. The note is kind `onboarding`, trust `system`; it goes through none of the owner-message paths, so
// `last_owner_ts`, `last_owner_device` (agent-cli's since-owner-spoke gates) and the owner rows never move for it.
//
// Exactly once per install: the claim is written to kv BEFORE anything is sent (one process, no await between the check and the write,
// so two polls cannot both pass), so a crash after the claim means no hello rather than two. Never for someone who is not new: the owner
// has written in any thread, or the agent was already set up. That is settled for good too, and never asked again.
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  newId,
  PHONE_NEEDS_SERVER,
  PHONE_SERVER_BUTTON,
  PHONE_SERVER_OFFER,
  PHONE_SERVER_PAGE,
  START_BOTH,
  START_CHOICES,
  START_LATER,
  START_OWN_AGENT,
  START_PROJECT,
  START_QUESTION,
} from '@talos-app/protocol'
import { agentNeverSetUp } from './agent-setup-state.ts'
import { ASK_AWAKE, HELLO_KV } from './awake-question.ts'
import { type BridgeContext, defaultThreadRef } from './context.ts'
import { onboardingNotification } from './notify.ts'
import { onOwnServer } from './own-server-files.ts'
import { say } from './owner-words.ts'
import { ownerHost } from './platform.ts'
import { kitSkillFile } from './supervisor/main-kit.ts'
import { deliverAgentMessage } from './tools/send.ts'

export { HELLO_KV }
export const HELLO_FILE = 'hello.json'
const MAX_BYTES = 512
const MAX_AGE_MS = 10 * 60_000
const MAX_AHEAD_MS = 60_000

export type PhoneState = 'connected' | 'not_connected'

export const HELLO_CHOICES = ['Write a message', 'Plan my day', 'Make a checklist']

/** What someone who closed the question reads. `name` is the agent's name in this computer's own settings. */
export const greeting = (name: string): string =>
  `Hi, I'm ${name}, your agent on ${say({ mac: 'this Mac', linux: 'this computer' })}. Let's do one small thing now. What would help?`

/** What the agent is told. Nothing in it comes from the request but which phone line it ends with. */
export function onboardingText(
  phone: PhoneState,
  hasServer = true,
  name = 'Talos',
  skillFile: string | null = kitSkillFile('talos-interview'),
  /** The server is the one inside the Mac app, which no phone reaches. */
  thisMacOnly = false,
): string {
  const later = hasServer
    ? 'I can also get to know you better. Any time, in Settings.'
    : 'I can also get to know you better. Any time, just ask me.'
  const lines = [
    `This note is from Talos's setup, not from the owner. Setup just finished, and Talos has asked them in this chat: "${START_QUESTION}" Don't greet them, and post nothing now. Wait for their answer:`,
    `- "${START_OWN_AGENT}": run the talos-interview skill now, in this chat.${skillFile ? ` Its file is ${skillFile}: if the skill isn't in your list, read that file and follow it.` : ''} Never search the disk for it.`,
    `- "${START_BOTH}": the same, and after the interview comes their project, as the skill says.`,
    hasServer
      ? `- "${START_PROJECT}": the app opens the screen for it. Post nothing here; if you read that answer, \`no_answer\`.`
      : `- "${START_PROJECT}": ask "What is it?" and work on it here, in this chat. There is no other screen for it.`,
    `- "${START_LATER}": they closed the question. Reply with exactly this text: "${greeting(name)}" and these \`choices\`: ${HELLO_CHOICES.map((c) => `"${c}"`).join(', ')}.`,
    'When they press one of those three buttons:',
    '1. Ask one short question that fits, with `choices` on `reply`. For a message: "What is it for?" with "Thank someone", "Ask for help", "Move a meeting". Ask one more only if you can\'t do it without.',
    '2. Then do it: put the finished thing in the chat, with the choices "Shorter", "Warmer", "Good" for a message, and "Shorter", "Change something", "Good" for a plan or a list. Under a message, also say "Nothing was sent." Write it yourself, from what they told you: no files, accounts or apps, nothing that asks for a permission.',
    `3. When they are happy with it, say one line: "${later}" That line is the setup offer. Make no other today, and start the setup interview only if they ask for it.`,
    'If they write something else, help with that instead. Use plain words and keep it short.',
  ]
  if (ownerHost() === 'mac')
    lines.push(
      'The first time something waits for their yes, a card or a permission, and no setup interview is open, add one line, once: "I ask before anything risky. You can change how much I ask in Settings, This Mac, Permissions."',
      `After their first reminder or schedule is saved, ${ASK_AWAKE}`,
    )
  if (!hasServer)
    lines.push(
      'This computer has no Talos server, so this chat is all they have: no cards, threads or Schedules page. Say nothing of a server, a relay or an update.',
      "This chat can't carry files. For one of theirs, ask for its name and folder and read it there. One you make goes into a folder they can find: tell them its name and place.",
      ...(ownerHost() === 'mac'
        ? [
            "Reminders and schedules work here all the same: `schedule_propose`, and a small Talos window on this Mac asks for their yes. The tool's answer gives you the line to say.",
            'When a call of yours needs a permission, the same small window asks them by itself. For anything else that needs their approval, say in the chat what works instead: you get it ready, they do the last step.',
          ]
        : ["Reminders don't work here yet, so don't offer one. Offer something you can do at once."]),
    )
  if (thisMacOnly)
    lines.push(
      'They have the whole Talos app on this Mac: cards, threads, projects, files and the Schedules page all work. Where a skill says what to do without a Talos server, that is not them.',
    )
  if (phone === 'not_connected')
    lines.push(
      thisMacOnly
        ? `A phone can't reach this Talos yet. Don't bring the phone up. If they ask, say: "${PHONE_NEEDS_SERVER} The steps are at [${PHONE_SERVER_BUTTON}](${PHONE_SERVER_PAGE})." ${PHONE_SERVER_OFFER}`
        : hasServer
          ? "Their phone isn't connected. Setup has just asked about it, so don't bring it up. If they ask: Settings, This Mac, Accounts, Connect a phone."
          : `This Mac has no Talos server, so a phone can't be connected yet. Don't bring the phone up. If they ask, say: "${PHONE_NEEDS_SERVER} The steps are in Settings, This Mac, Accounts: ${PHONE_SERVER_BUTTON}." ${PHONE_SERVER_OFFER} Never promise to connect the phone without a server.`,
    )
  return lines.join('\n')
}

export type Verdict = { ok: true; phone: PhoneState } | { ok: false; why: string }

/** Judges the request file by what it is. Pure of the bridge; `uid` and `now` are seams for a test. */
export function readRequest(path: string, now: number, uid: number | undefined = process.getuid?.()): Verdict {
  let st: ReturnType<typeof lstatSync>
  try {
    st = lstatSync(path)
  } catch {
    return { ok: false, why: 'missing' }
  }
  if (!st.isFile() || st.isSymbolicLink()) return { ok: false, why: 'not a plain file' }
  if (uid !== undefined && st.uid !== uid) return { ok: false, why: 'not this user’s file' }
  if ((st.mode & 0o022) !== 0) return { ok: false, why: 'others can write it' }
  if (st.size > MAX_BYTES) return { ok: false, why: 'too big' }
  let o: unknown
  try {
    o = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { ok: false, why: 'not JSON' }
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return { ok: false, why: 'not an object' }
  const r = o as Record<string, unknown>
  // exactly these keys: a request that carries anything else (a `text`, say) is not ours
  if (Object.keys(r).some((k) => !['v', 'action', 'phone', 'ts'].includes(k)))
    return { ok: false, why: 'unknown field' }
  if (r.v !== 1 || r.action !== 'hello') return { ok: false, why: 'wrong version or action' }
  if (r.phone !== 'connected' && r.phone !== 'not_connected') return { ok: false, why: 'unknown phone state' }
  const at = typeof r.ts === 'string' ? Date.parse(r.ts) : Number.NaN
  if (!Number.isFinite(at)) return { ok: false, why: 'no time' }
  if (at > now + MAX_AHEAD_MS) return { ok: false, why: 'from the future' }
  if (now - at > MAX_AGE_MS) return { ok: false, why: 'stale' }
  return { ok: true, phone: r.phone }
}

export type HelloOutcome = 'none' | 'sent' | 'already' | 'not_new' | 'refused' | 'not_live'

// only the live main bridge talks to main; a thread's worker or a headless one leaves the request where it is
const speaksForMain = (ctx: BridgeContext): boolean => ctx.mode === 'live' && !ctx.worker

/** Asks a new person how they want to start, once. `agentDir`: the agent folder, when known; one that somebody already set up is not asked. Never throws. */
export async function sayHello(ctx: BridgeContext, asked: PhoneState, agentDir?: string): Promise<HelloOutcome> {
  if (!speaksForMain(ctx)) return 'not_live'
  const thisMacOnly = onOwnServer(ctx.env)
  const phone = thisMacOnly ? 'not_connected' : asked // the device that was connected is this Mac's own window
  try {
    if (ctx.store.kvGet(HELLO_KV) !== undefined) return 'already'
    const now = ctx.clock.now()
    const iso = new Date(now).toISOString()
    const known = ctx.store.ownerRowsSince(new Date(0).toISOString(), 1).length > 0
    if (known || (agentDir !== undefined && !agentNeverSetUp(agentDir))) {
      ctx.store.kvSet(HELLO_KV, JSON.stringify({ state: 'not_new', at: iso }))
      return 'not_new'
    }
    // the claim, before anything goes out: no await between the check above and this write
    ctx.store.kvSet(HELLO_KV, JSON.stringify({ state: 'sent', phone, at: iso }))
    const thread = defaultThreadRef(ctx)
    const { name } = ctx.config.config.agent
    await deliverAgentMessage(
      ctx,
      {
        id: newId('m'),
        thread_id: thread.id,
        author: 'agent',
        kind: 'text',
        text: START_QUESTION,
        format: 'plain',
        choices: START_CHOICES,
        attachments: [],
        via: 'app',
        created_at: iso,
      },
      { settles: false },
    )
    await ctx.emit(
      onboardingNotification({
        thread,
        text: onboardingText(phone, !!ctx.env.relayUrl, name, undefined, thisMacOnly),
        ts: iso,
        id: `onb_${now.toString(36)}`,
      }),
    )
    return 'sent'
  } catch (e) {
    ctx.log.warn('onboarding hello failed', { error: (e as Error).message })
    return 'refused'
  }
}

/**
 * Looks for the Mac app's request and, when it is good, says the hello. Called from the bridge's poll (and a few seconds after it
 * starts). Never throws.
 */
export async function pollOnboardingHello(ctx: BridgeContext, dir: string, agentDir?: string): Promise<HelloOutcome> {
  if (!speaksForMain(ctx)) return 'not_live'
  const file = join(dir, HELLO_FILE)
  try {
    lstatSync(file)
  } catch {
    return 'none'
  }
  const verdict = readRequest(file, ctx.clock.now())
  // the request is read once: whatever it said, it is not read again
  try {
    unlinkSync(file)
  } catch {
    // already gone
  }
  if (!verdict.ok) {
    ctx.log.warn('onboarding request refused', { why: verdict.why })
    return 'refused'
  }
  return sayHello(ctx, verdict.phone, agentDir)
}
