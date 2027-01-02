// The owner's card for an SDK thread's tool ask (#172). A tool request the SDK cannot decide by itself (can-use-tool.ts) reaches the
// owner as the SAME permission card a pane thread's hook raises: this sink sends one `perm` line to the live bridge's hub socket (hub/server.ts,
// `sdk: true`), the relay makes the card (permission/relay.ts), the owner's signed tap comes back as the line's answer, and that answer is
// handed to the thread's `ToolAsks.answer` with the ask's own nonce. Nothing here can allow a call: only an `allow` the hub reports from the
// owner's signed tap becomes an accept. A refusal, a closed card, no answer, a hub that is not there, or a withdrawn ask is a decline.
import { createConnection, type Socket } from 'node:net'
import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import {
  clipUnits,
  HUB_PERM_NOTE_MAX,
  HubPermResult,
  type SdkApprovalDecisionT,
  type SdkPermissionAskT,
} from '@talos-app/protocol'
import { SCHEDULE_ASK } from '../guards/own-rules.ts'
import { say as words } from '../owner-words.ts'
import { NO_ANSWER_YET } from '../permission/question-words.ts'
import { NOBODY_TO_ASK, OPENS_NOT_SHOWN } from '../permission/sdk-ask.ts'
import { approvalPresentation, approvalPrompt, describeSuggestions } from './ask-card.ts'
import { otherLine } from './ask-line.ts'
import { answersFromCard, anyAnswered } from './ask-questions.ts'
import type { ToolAsk, ToolAskSink, ToolAsks } from './can-use-tool.ts'
import type { ApprovalState } from './trace.ts'

const LINE_MAX = 600_000
/** How long a socket that closed with no answer is given before the ask is declined: a host that is about to stop (the Mac shutting down ends the hub first) must tell the agent nothing. */
export const LOST_HUB_GRACE_MS = 5000

export type OwnerCardDeps = {
  /** The live bridge's hub socket (`run/hub.sock`). */
  sockPath: string
  /** This sink is Main's: its lines name no thread (the hub reads a thread-less SDK line as Main's, hub/server.ts `proveSdkMain`). */
  main?: boolean
  /** The supervisor's nonce for this thread, when one is on file (the hub's proof for a thread with no pane). */
  nonce: (thread: string) => string | null
  /** The thread's asks, as the runner holds them now (null: the session is gone). */
  asks: (thread: string) => Pick<ToolAsks, 'answer'> | null
  trace?: {
    approval(
      thread: string,
      a: {
        requestId: string
        toolUseId?: string
        tool?: string
        state: ApprovalState
        prompt?: string
        reason?: string
        by?: 'talos'
      },
    ): void
  }
  audit?: (event: string, fields?: Record<string, string>) => void
  /** Is Remote Control on for the chat? Without it nobody answers in the Claude app: a hook of the person's own did (absent: unknown, as on). */
  remote?: (thread: string) => boolean
  /** Timers for the wait after a lost socket (default: real ones, which never keep the process alive). */
  clock?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void }
  /** Test seam: how the socket is opened (default: node's). */
  connect?: (path: string) => Socket
}

/** The updates as the card's third choice can show them: allow rules of the call's own tool, each with its text. Anything else: none. */
function offerOf(a: ToolAsk): { tool: string; content: string }[] | undefined {
  if (a.suppressAlwaysAllowRule === true || a.updates.length === 0) return undefined
  const out: { tool: string; content: string }[] = []
  for (const u of a.updates as PermissionUpdate[]) {
    if (u.type !== 'addRules' || u.behavior !== 'allow') return undefined
    for (const r of u.rules) {
      if (r.toolName !== a.toolName || typeof r.ruleContent !== 'string' || r.ruleContent.trim() === '')
        return undefined
      out.push({ tool: r.toolName, content: r.ruleContent })
    }
  }
  return out.length > 0 ? out : undefined
}

const asRequest = (a: ToolAsk): SdkPermissionAskT => ({
  requestId: a.toolUseID.slice(0, 200),
  thread: a.thread,
  toolUseId: a.toolUseID.slice(0, 200),
  tool: a.toolName,
  input: a.toolInput,
  kind: 'approval',
  ...(a.title ? { title: a.title.slice(0, 2000) } : {}),
  ...(a.description ? { description: a.description.slice(0, 4000) } : {}),
  ...(a.decisionReason ? { decisionReason: a.decisionReason.slice(0, 4000) } : {}),
  ...(a.suppressAlwaysAllowRule ? { suppressAlwaysAllowRule: true } : {}),
  ...(a.defaultToNo ? { defaultToNo: true } : {}),
  ...(a.matchedAskRule ? { matchedAskRule: a.matchedAskRule } : {}),
  suggestions: a.updates.slice(0, 20) as Record<string, unknown>[],
})

/** The whole refusal when the card could not show what a yes opens. */
export const OPENS_TOO_OLD =
  'A part of this Talos is too old to show the owner what a yes would open, so the answer is no. Work in your own folder.'
/** The whole refusal on a computer without a relay, where nothing could show the question. The agent hears it at once. */
const nobodyToAsk = (a: ToolAsk): string =>
  a.kind === 'question'
    ? "Nothing was asked: question forms can't be shown here. Ask the owner the same in the chat now: `reply` with one short question, and its options as `choices`."
    : `${words({
        mac: "Not allowed: this needs the owner's own yes, and Talos isn't open on this Mac, so its small window can't ask them.",
        linux: "Not allowed: this needs the owner's own yes, and nothing on this computer can ask them.",
      })} Don't try it another way. Tell them in the chat, in one or two plain sentences, what you wanted to do and why, and what works instead: a safer way you can do without asking, or that they do this step themselves${words({ mac: ', or that they open Talos and tell you to try again. The small window then asks', linux: '' })}. A yes in the chat doesn't allow it.`
const REASON_CAP = 400
const HEAD_CAP = HUB_PERM_NOTE_MAX - REASON_CAP - 1
const ONCE_ONLY = 'This can only be allowed once.'
const LOOK_CLOSELY = 'Claude Code asks you to look closely at this one: approve it only if you are sure.'

/**
 * The words shown on the card with the call. What the owner must weigh comes first (the caution, the warnings, what "for the session"
 * would change); the reason it asked comes last, with a small cap of its own, so it can never push those out. When the warnings and
 * changes cannot be shown whole, or the SDK asked not to open on approve, there is no session choice: allowed once only.
 * `once`: the same without all that is about the session or a rule, for the Mac app's small window, whose yes counts one time.
 */
export function cardNote(a: ToolAsk): { note: string; once: string; prompt: string; session: boolean } {
  const req = asRequest(a)
  const prompt = approvalPrompt(req)
  const shown = approvalPresentation({ permissionMode: a.mode ?? 'default', prompt, ask: req })
  const changes = describeSuggestions(a.fallbackRule ? [] : a.updates)
  const override =
    shown.fullAccessOverride === undefined
      ? null
      : shown.fullAccessOverride === 'ask_rule'
        ? 'One of your own "ask first" rules stopped this call.'
        : `${a.decisionReason?.includes(SCHEDULE_ASK) ? 'Talos' : 'Claude Code'}'s own check stopped this call, even with full access.`
  const build = (withSession: boolean): string =>
    [
      a.defaultToNo ? LOOK_CLOSELY : null,
      withSession ? null : ONCE_ONLY,
      changes.warning ?? null,
      ...a.warnings,
      changes.lines.length > 0 ? `Allowing it for the session would: ${changes.lines.join('; ')}.` : null,
      override,
    ]
      .filter((x): x is string => x !== null)
      .join(' ')
  let session = offerOf(a) !== undefined && a.defaultToNo !== true
  let head = build(session)
  if (head.length > HEAD_CAP) {
    session = false
    head = clipUnits(build(false), HEAD_CAP)
  }
  const why = shown.reason ? clipUnits(`Why it asked: ${shown.reason}.`, REASON_CAP) : ''
  const once = [a.defaultToNo ? LOOK_CLOSELY : null, override, why].filter(Boolean).join(' ')
  return { note: [head, why].filter(Boolean).join(' '), once, prompt, session }
}

export function createOwnerCardSink(d: OwnerCardDeps): ToolAskSink {
  const open = new Map<string, { sock: Socket; stop: () => void; over: (why: string) => void; back: () => void }>()
  const key = (thread: string, id: string) => `${thread}\u0000${id}`
  const open_connect = d.connect ?? ((p: string) => createConnection(p))

  const say = (event: string, a: ToolAsk, extra: Record<string, string> = {}) =>
    d.audit?.(event, { thread: a.thread, tool: a.toolName.slice(0, 60), ...extra })

  return {
    ask(a) {
      const k = key(a.thread, a.toolUseID)
      // a question or an MCP form rides the same line as an approval (ask-line.ts); only a tool approval can be allowed for the session
      const other = a.kind === undefined ? null : otherLine(a)
      const { note, once, prompt, session } =
        other === null
          ? cardNote(a)
          : {
              note: 'problem' in other ? '' : (other.note ?? ''),
              once: undefined,
              prompt: 'problem' in other ? '' : other.prompt,
              session: false,
            }
      const trace = (state: ApprovalState, reason?: string) =>
        d.trace?.approval(a.thread, {
          requestId: a.toolUseID,
          toolUseId: a.toolUseID,
          tool: a.toolName,
          state,
          prompt,
          ...(reason ? { reason } : {}),
        })
      const nonce = d.nonce(a.thread)
      let finished = false
      let lostTimer: unknown
      const clock = d.clock ?? {
        setTimeout: (fn: () => void, ms: number) => {
          const h = setTimeout(fn, ms)
          h.unref()
          return h
        },
        clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
      }
      const clearLost = () => {
        if (lostTimer !== undefined) clock.clearTimeout(lostTimer)
        lostTimer = undefined
      }
      const lineId = `sdk-${a.nonce}`.slice(0, 64)
      const finish = (
        decision: SdkApprovalDecisionT,
        feedback?: string,
        why?: string,
        answers?: Record<string, string | string[]>,
        unanswered?: boolean,
      ) => {
        if (finished) return
        finished = true
        clearLost()
        const entry = open.get(k)
        open.delete(k)
        // the ask's own nonce: an answer meant for an ask that was replaced or withdrawn never lands on a newer one
        const taken = d.asks(a.thread)?.answer(a.toolUseID, a.nonce, decision, feedback, answers, unanswered) ?? false
        if (taken) trace(decision, why)
        else say('sdk_ask_answer_stale', a, { decision })
        if (!entry) return
        // an allow tells the hub, on the same connection, whether the ask took it: the card reads "done" only then, else "no longer waiting"
        // (an answered question and a resume answer are acked the same way: their cards read "Sent" only once the ask took the answer)
        if ((decision === 'accept' || decision === 'acceptForSession') && !entry.sock.destroyed) {
          entry.sock.end(`${JSON.stringify({ t: 'perm_ack', id: lineId, taken })}\n`)
        } else entry.sock.destroy()
      }
      // an MCP form nobody answered is dismissed ("cancel"); "decline" is the owner's own no
      const declined = (why: string, ranOut?: string) =>
        finish(
          a.kind === 'elicitation' ? 'cancel' : 'decline',
          `Talos could not get the owner's answer for this call (${why}). It was not allowed.${
            ranOut
              ? ` Its card was ${ranOut}. If the owner asks to be asked again about that card, make exactly this call again, with nothing changed or added. They then get a new card, and only their answer to it allows the call.`
              : ''
          }`,
          why,
          undefined,
          why === 'timeout',
        )
      if (other !== null && 'problem' in other) {
        say('sdk_ask_refused', a, { problem: other.problem })
        trace('pending')
        return declined(other.problem)
      }
      if (nonce === null) {
        trace('pending')
        return declined('no_proof')
      }
      let sock: Socket
      try {
        sock = open_connect(d.sockPath)
      } catch {
        trace('pending')
        return declined('no_hub')
      }
      const entry = {
        sock,
        stop: () => {
          finished = true
          clearLost()
        },
        over: (why: string) => void sock.write(`${JSON.stringify({ t: 'perm_over', id: lineId, why })}\n`),
        back: () => {
          entry.stop()
          entry.over('back')
          trace('cancel') // until the result says more
        },
      }
      open.set(k, entry)
      trace('pending')
      sock.setEncoding('utf8')
      let buf = ''
      sock.on('connect', () => {
        const line = {
          t: 'perm',
          id: lineId,
          ...(d.main ? {} : { thread_id: a.thread }),
          nonce,
          sdk: true,
          cwd: a.cwd,
          ...(a.defaultToNo ? { default_to_no: true } : {}),
          // a form is not a call the agent can make again, and a sub-agent's refusal never reaches the thread's agent
          ...(a.kind === undefined && a.agentId === undefined ? { ask_again: true } : {}),
          tool_name: other !== null && !('problem' in other) ? other.tool_name : a.toolName,
          tool_input: other !== null && !('problem' in other) ? other.tool_input : a.toolInput,
          ...(note ? { note } : {}),
          ...(once !== undefined ? { note_once: once } : {}),
          ...(a.opens ? { opens: a.opens } : {}),
          ...(session ? { suggest: { rules: offerOf(a) } } : {}),
        }
        sock.write(`${JSON.stringify(line)}\n`)
      })
      sock.on('data', (chunk: string) => {
        buf += chunk
        if (buf.length > LINE_MAX) return declined('too_large')
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        let parsed: ReturnType<typeof HubPermResult.safeParse>
        try {
          parsed = HubPermResult.safeParse(JSON.parse(buf.slice(0, nl)))
        } catch {
          return declined('unreadable')
        }
        if (!parsed.success) return declined('unreadable')
        const r = parsed.data
        if (r.reason === NOBODY_TO_ASK)
          return finish(a.kind === 'elicitation' ? 'cancel' : 'decline', nobodyToAsk(a), NOBODY_TO_ASK, undefined, true)
        if (a.kind === 'question') {
          // the owner's answers, by card position; none of them is "no answer yet" (nothing is made up for the agent)
          if (r.decision !== 'answer') return declined(r.reason ?? r.decision)
          const mapped = answersFromCard(r.answers ?? {}, a.questions ?? [], r.choices, a.toolInput)
          return anyAnswered(mapped)
            ? finish('accept', undefined, 'owner', mapped)
            : finish('decline', NO_ANSWER_YET, 'no_answer')
        }
        // only the hub's `allow` (the owner's signed tap) accepts; "for the session" only on a card that offered it
        // and what a yes opens was on the card: an older hub does not say so, and its card did not show it
        if (r.reason === OPENS_NOT_SHOWN || (r.decision === 'allow' && a.opens && r.opens !== true))
          return finish('decline', OPENS_TOO_OLD, OPENS_NOT_SHOWN, undefined, true)
        if (r.decision === 'allow') return finish(r.session === true && session ? 'acceptForSession' : 'accept')
        if (r.decision === 'deny')
          return finish('decline', r.note ?? (r.reason === 'owner' ? undefined : r.reason), r.reason ?? 'owner')
        declined(r.reason ?? r.decision, r.card_id)
      })
      // a socket lost with no answer is declined only after a grace: if this host is stopping meanwhile, the agent is told nothing
      const lost = (why: string) => {
        if (finished || lostTimer !== undefined) return
        lostTimer = clock.setTimeout(() => {
          lostTimer = undefined
          declined(why)
        }, LOST_HUB_GRACE_MS)
      }
      sock.on('error', () => lost('no_hub'))
      sock.on('close', () => lost('closed'))
    },
    passed(thread, toolUseID, tool, why) {
      d.audit?.('sdk_no_card', { thread, tool: tool.slice(0, 60), why })
      d.trace?.approval(thread, {
        ...{ requestId: toolUseID, toolUseId: toolUseID, tool, state: 'accept', reason: why, by: 'talos' },
      })
    },
    withdrawn(thread, toolUseID, end) {
      const k = key(thread, toolUseID)
      const entry = open.get(k)
      if (!entry) return
      // the card closes now and the connection stays: the call's result, however late, may say how it was answered
      if (end === 'unclear') return entry.back()
      open.delete(k)
      entry.stop() // the ask is over: the close that follows answers nothing
      // closing the connection closes the card on every device (the hub treats it as the hook leaving)
      const inClaude = end !== undefined && d.remote?.(thread) !== false
      if (inClaude) entry.over(end)
      if (end) entry.sock.end()
      else entry.sock.destroy()
      const state = end === undefined ? 'cancel' : end === 'allowed' ? 'accept' : 'decline'
      const reason = inClaude ? { reason: 'Answered in Claude.' } : {}
      d.trace?.approval(thread, { requestId: toolUseID, toolUseId: toolUseID, state, ...reason })
    },
  }
}
