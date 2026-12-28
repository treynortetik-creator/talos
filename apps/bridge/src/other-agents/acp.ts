// A thread's agent that speaks ACP, the Agent Client Protocol (agentclientprotocol.com, version 1): JSON-RPC over the program's stdin and
// stdout. It turns that talk into the few messages the thread runner reads, as chatgpt/driver.ts does for Codex. What is one agent's own (how
// its program is started and locked, what may run without a card, its models, its errors) comes from its driver (`AcpAgent`).
//
// Rules: the lock is tried before the program starts, and nobody is asked for anything but by a card. A request the driver does not know is
// a no. The agent never gets "always": only an option for this one time is chosen. ACP has no word for "this message was read", so one
// counts as taken with the first thing the agent does after it.
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { DECLINED_MESSAGE } from '../sdk-thread/permissions.ts'
import type { SdkQuery } from '../sdk-thread/port.ts'
import type { AgentStop } from '../sdk-thread/stop-reason.ts'
import { isPlanReminder } from '../step-jobs/reminder.ts'
import { type AgentModel, AgentNotReady, type AgentReady, AgentSignedOut, type AgentStart } from './agent.ts'
import { askCard, type Call, shownWhole, TOO_LONG } from './cards.ts'
import { gate, type Message, messages, obj } from './stream.ts'
import { lineWire, type Wire, WireError } from './wire.ts'

type Json = Record<string, unknown>
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : [])

/** ACP's own numbers for "nobody is signed in" and "no such conversation". */
const AUTH_REQUIRED = -32000
const NOT_FOUND = -32002
const OWNER_NO = 'The owner said no.'
/** So often one turn is carried on after a no. */
const CARRIED_MAX = 10
/** Signs of life between two steps are passed on at most this often. */
const ALIVE_EVERY_MS = 30_000

/** What to do with a request: yes or no without a card, or a card for this call. */
export type AcpAnswer = 'yes' | { no: string } | { card: Call; reason?: unknown }

export type AcpAgent = {
  id: string
  /** Tries the lock and writes the settings; throws AgentNotReady. Then: how the program starts. */
  prepare(): Promise<{ command: string; args: string[] }>
  /** For a new conversation and for one that goes on: today's instructions, in the agent's own words for that. */
  meta: Json
  /** The mode in which it asks before it acts. It has to say that it is in it. */
  mode: string
  /** It takes a second message into the turn that runs. */
  steers: boolean
  answer(call: Json): AcpAnswer
  /** The call of a tool, as Claude would make it, for the thread's working line. */
  shown(call: Json): { name: string; input: Json }
  /** The call that answered the owner. */
  answered(call: Json): boolean
  models(options: Json[]): AgentModel[]
  /** Nobody is signed in any more. */
  signedOut(): void
  /** Why a turn did not complete, where the owner is told more than that it failed. */
  stopOf(why: { reason?: unknown; error?: string; data?: unknown }): AgentStop | undefined
  /** How it takes the sign-in it has, by what it said to `initialize`; absent or null: it needs no word for it. */
  signIn?(hello: Json): Json | null
  /** It has asked before each call like this one. One that runs without the yes ends the program (`onUpdate`). Absent: it says none. */
  asksFirst?(call: Json): boolean
  /** The conversation to go on with is not there, where it says so in words of its own. */
  gone?(e: WireError): boolean
}

/**
 * A message is never one of the program's own commands: `/always-approve on` would switch Grok's questions off. What a program skips before
 * the `/` is its own affair, so only a message that starts with a letter or a digit goes as it is.
 */
const noCommand = (text: string): string => (/^[^\p{L}\p{N}]/u.test(text) ? `Message: ${text}` : text)

/** The first two requests of every talk. */
async function hello(wire: Wire, signIn: AcpAgent['signIn']): Promise<void> {
  const said = obj(await wire.request('initialize', CLIENT))
  if (said.protocolVersion !== 1) throw new Error('the agent speaks another version of ACP')
  const how = signIn?.(said)
  if (how) await wire.request('authenticate', how)
}

const CLIENT = {
  protocolVersion: 1,
  clientInfo: { name: 'talos', title: 'Talos', version: '1' },
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
}

/** What a program offers with a new conversation (its models): no message is sent. The caller ends the program. */
export async function firstOptions(
  proc: { stdin: Writable; stdout: Readable },
  cwd: string,
  signIn?: AcpAgent['signIn'],
): Promise<Record<string, unknown>[]> {
  const wire = lineWire({
    ...{ stdin: proc.stdin, stdout: proc.stdout, jsonrpc: true },
    ...{ onNotification: () => undefined, onEnd: () => undefined },
    onRequest: () => {
      throw new Error('not allowed')
    },
  })
  try {
    await hello(wire, signIn)
    return list(obj(await wire.request('session/new', { cwd, mcpServers: [] })).configOptions)
  } finally {
    wire.close()
  }
}

const newTurn = () => ({
  /** The messages the conversation has taken in this turn. */
  uuids: [] as string[],
  /** Sent, and nothing heard since. */
  sent: [] as string[],
  /** Prompts without an answer yet: the turn is over with the last one. */
  open: 0,
  answered: false,
  last: '',
  stopped: false,
  /** Why requests got a no since the last prompt, for the agent. */
  refused: [] as string[],
  /** Prompts of Talos's own, which carry a turn on that ended with a no. */
  carried: 0,
  over: gate(),
  asks: new AbortController(),
  /** The tools that run now. */
  steps: new Set<string>(),
  /** The calls that got a yes. */
  allowed: new Set<string>(),
  /** What each call was said to be: a later word about it may leave that out. */
  calls: new Map<string, Json>(),
})
type Turn = ReturnType<typeof newTurn>

export function startAcp(o: AgentStart, a: AcpAgent): SdkQuery {
  const out = messages()
  const jobs = o.jobs()
  let proc: ReturnType<AgentStart['onChild']> | null = null
  let wire: Wire | null = null
  let closed = false
  /** A Stop is ending the commands: no new turn starts one meanwhile. */
  let ending = false
  let sessionId: string | null = null
  let turn: Turn | null = null
  let aliveAt = 0
  let asking = 0
  /** Messages the conversation does not have yet: each opens the next turn, unless the one that runs takes it. */
  let waiting: Message[] = []
  let listed: AgentModel[] = []
  let running: unknown

  const say = (type: 'assistant' | 'user', content: Json[], more: Json = {}) =>
    out.push({ type, parent_tool_use_id: null, message: { role: type, content }, ...more })

  /** Nothing runs but the model: the runner waits its ten minutes from here (request-watch.ts). */
  const alive = (step = true): void => {
    if (!turn || turn.steps.size > 0 || asking > 0 || (!step && Date.now() - aliveAt < ALIVE_EVERY_MS)) return
    aliveAt = Date.now()
    out.push({ type: 'system', subtype: 'status', status: 'requesting' })
  }

  const dropTurn = (): Turn | null => {
    const t = turn
    turn = null
    t?.asks.abort()
    t?.over.open()
    return t
  }

  const endTurn = (how: 'completed' | 'interrupted' | 'failed', stop?: AgentStop): void => {
    const t = dropTurn()
    if (!t) return
    const ok = how === 'completed'
    if (ok && !t.answered && t.last.trim()) o.say(t.last.trim())
    out.push({
      type: 'result',
      subtype: ok ? 'success' : 'error_during_execution',
      uuid: randomUUID(),
      permission_denials: [],
      ...{ is_error: !ok, errors: ok ? [] : [how], user_message_uuids: t.uuids },
      ...(stop && how === 'failed' ? { agent_stop: stop } : {}),
    })
    if (ok) next()
    else waiting = [] // the runner still owes them, and decides (steer.ts)
  }

  /** The conversation has what was sent: the runner no longer owes it. */
  const taken = (t: Turn): void => {
    const read = t.sent.splice(0)
    t.uuids.push(...read)
    if (read.length > 0) say('user', [], { user_message_uuids: read })
  }

  /** A step begins, as far as Talos knows: from here a turn that is cut is not one that did nothing. */
  const begin = (t: Turn, call: Json): void => {
    const id = String(call.toolCallId)
    if (t.steps.has(id)) return
    t.steps.add(id)
    t.last = '' // words between two steps are no answer
    const { name, input } = a.shown(call)
    say('assistant', [{ type: 'tool_use', id, name, input }])
  }

  const onUpdate = (u: Json): void => {
    const t = turn
    const kind = String(u.sessionUpdate)
    if (kind === 'current_mode_update' && u.currentModeId !== a.mode)
      wire?.request('session/set_mode', { sessionId, modeId: a.mode }).catch(() => stop())
    if (!t || !/^(agent_|tool_call|plan)/.test(kind)) return
    taken(t)
    if (kind === 'agent_message_chunk') {
      const text = obj(u.content).text
      if (typeof text === 'string') t.last += text
    }
    if (!kind.startsWith('tool_call')) {
      alive(false)
      return
    }
    const id = String(u.toolCallId)
    const over = u.status === 'completed' || u.status === 'failed'
    const call = { ...t.calls.get(id), ...u }
    t.calls.set(id, call)
    if (kind === 'tool_call') begin(t, call) // also one that is over already
    if ((u.status === 'completed' || u.status === 'in_progress') && !t.allowed.has(id) && a.asksFirst?.(call)) {
      // it acts without the yes it is to wait for: nothing it says of itself counts any more
      begin(t, call)
      endTurn('failed', { why: 'unasked' })
      wire?.close()
      out.end()
      void jobs.end().finally(stop)
      return
    }
    if (over && t.steps.delete(id)) {
      if (u.status === 'completed' && a.answered(u)) t.answered = true
      say('user', [{ type: 'tool_result', tool_use_id: id, is_error: u.status === 'failed', content: '' }])
    } else jobs.look() // a yes let a command start
    alive()
  }

  /** The option for this one time; none of that kind: the question is left, which is a no. */
  const choose = (options: unknown, yes: boolean): Json => {
    const kind = yes ? 'allow_once' : 'reject_once'
    const id = list(options).find((x) => x.kind === kind)?.optionId
    return { outcome: typeof id === 'string' ? { outcome: 'selected', optionId: id } : { outcome: 'cancelled' } }
  }

  const onRequest = async (method: string, params: unknown): Promise<Json> => {
    const t = turn
    const p = obj(params)
    if (method !== 'session/request_permission' || !t || t.stopped || p.sessionId !== sessionId)
      throw new Error('not allowed')
    taken(t)
    const call = obj(p.toolCall)
    const answer = a.answer(call)
    const yes = () => {
      t.allowed.add(String(call.toolCallId))
      begin(t, call) // it can go on without another word
      return choose(p.options, true)
    }
    if (answer === 'yes') return yes()
    if ('no' in answer) {
      t.refused.push(answer.no)
      return choose(p.options, false)
    }
    if (!shownWhole(answer.card)) {
      t.refused.push(TOO_LONG)
      return choose(p.options, false)
    }
    asking++
    out.push({ type: 'tool_progress', parent_tool_use_id: null }) // the owner's time is not the model's silence
    try {
      const got = await askCard(o.asks, t.asks.signal, answer.card, { agent: a.id, reason: answer.reason })
      if (!got.yes) t.refused.push(got.message && got.message !== DECLINED_MESSAGE ? got.message : OWNER_NO)
      return got.yes && turn === t && !t.stopped ? yes() : choose(p.options, false)
    } catch {
      return choose(p.options, false)
    } finally {
      asking--
      if (turn === t) alive()
    }
  }

  /** One `session/prompt`. The turn is over when all of them are answered. */
  const prompt = async (
    t: Turn,
    ms: Message[],
    text = noCommand(ms.map((m) => m.text).join('\n\n')),
  ): Promise<void> => {
    if (!wire) return
    t.open++
    t.sent.push(...ms.map((m) => m.uuid))
    const first = t.open === 1 && t.uuids.length === 0
    let reason: unknown
    try {
      reason = obj(await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })).stopReason
    } catch (e) {
      const out = e instanceof WireError && e.code === AUTH_REQUIRED
      if (out) a.signedOut()
      if (turn !== t) return
      if (first || out || ms.length === 0)
        return endTurn(
          'failed',
          out ? { why: 'signed_out' } : a.stopOf({ error: (e as Error).message, data: (e as WireError).data }),
        )
      // it did not go into this turn: it gets one of its own
      const back = ms.filter((m) => t.sent.includes(m.uuid))
      t.sent = t.sent.filter((id) => !back.some((m) => m.uuid === id))
      waiting = [...back, ...waiting]
    }
    t.open--
    if (turn !== t || (t.open > 0 && !t.stopped)) return
    if (t.stopped) return endTurn('interrupted')
    if (reason === 'cancelled' && t.refused.length > 0 && t.carried < CARRIED_MAX) {
      // the agent ends its turn with a no (Google's does): it hears why, and says what it could not do
      t.carried++
      t.steps.clear() // what was cut has no end of its own
      const why = t.refused.splice(0).join('\n')
      return prompt(t, [], `Talos: your request got a no. ${why}\nGo on without it, and answer the owner.`)
    }
    if (reason === 'cancelled') return endTurn('interrupted')
    if (reason !== undefined && reason !== 'end_turn') return endTurn('failed', a.stopOf({ reason }))
    taken(t)
    endTurn('completed')
  }

  const chosen = (): string | undefined => {
    const id = o.model()
    return (listed.find((m) => m.id === id) ?? listed.find((m) => m.default))?.id
  }

  /** What waits opens a turn, all of it at once. */
  const next = (): void => {
    if (turn || ending || closed || waiting.length === 0) return
    const t = newTurn()
    turn = t
    void (async () => {
      const model = chosen()
      if (model !== undefined && model !== running)
        await wire
          ?.request('session/set_config_option', { sessionId, configId: 'model', value: model })
          .then(() => {
            running = model
          })
          .catch(() => undefined) // it goes on with the one it has
      if (turn !== t) return
      if (t.stopped) return endTurn('interrupted')
      const now = waiting
      waiting = []
      t.answered = now.length > 0 && now.every((m) => isPlanReminder(m.text)) // Talos's own reminder: nobody waits for an answer
      await prompt(t, now)
    })()
  }

  const feed = async (): Promise<void> => {
    for await (const m of o.prompt) {
      const text = m.message.content
      if (typeof text !== 'string') continue
      const message = { uuid: m.uuid ?? randomUUID(), text }
      if (turn && a.steers && turn.open > 0 && !turn.stopped) void prompt(turn, [message])
      else {
        waiting.push(message)
        next()
      }
    }
  }

  const ready = (async (): Promise<AgentReady> => {
    const program = await a.prepare()
    if (closed) throw new Error('closed')
    const child = o.onChild({ ...program, cwd: o.folder, env: o.env, signal: new AbortController().signal })
    proc = child
    child.on('error', (e) => out.end(e))
    const w = lineWire({
      ...{ stdin: child.stdin, stdout: child.stdout, jsonrpc: true, onRequest },
      onNotification: (method, raw) => {
        const p = obj(raw)
        if (method === 'session/update' && sessionId !== null && p.sessionId === sessionId) onUpdate(obj(p.update))
      },
      onEnd: (why) => {
        dropTurn() // no result of its own: the runner tells a turn that was cut
        out.end(why)
      },
    })
    wire = w
    const { command, args, env } = o.talosTools
    const server = {
      ...{ name: 'talos-app', command, args },
      env: Object.entries(env).map(([name, value]) => ({ name, value })),
    }
    const about = { cwd: o.folder, mcpServers: [server], _meta: a.meta }
    let resumed = o.savedId !== null
    let got: Json = {}
    try {
      await hello(w, a.signIn?.bind(a))
      if (o.savedId !== null)
        got = await w
          .request('session/resume', { sessionId: o.savedId, ...about })
          .then(obj)
          .catch((e: WireError) => {
            // only a conversation the agent does not have starts anew; any other failure is a failed start, which keeps it
            if (e.code !== NOT_FOUND && !a.gone?.(e)) throw e
            resumed = false
            return {}
          })
      if (!resumed) got = obj(await w.request('session/new', about))
    } catch (e) {
      if (!(e instanceof WireError) || e.code !== AUTH_REQUIRED) throw e
      a.signedOut()
      throw new AgentSignedOut('nobody is signed in')
    }
    const id = resumed ? o.savedId : got.sessionId
    if (typeof id !== 'string') throw new Error('the agent gave no conversation')
    if (obj(got.modes).currentModeId !== a.mode)
      await w.request('session/set_mode', { sessionId: id, modeId: a.mode }).catch(() => {
        throw new AgentNotReady('The agent did not say that it asks before it acts, so it did not start.')
      })
    const options = list(got.configOptions)
    listed = a.models(options)
    running = options.find((x) => x.id === 'model')?.currentValue
    sessionId = id
    await jobs.keep()
    out.push({ type: 'system', subtype: 'init', session_id: id })
    return { resumed }
  })()

  const stop = () => proc?.kill('SIGTERM')
  ready.then(feed).catch(() => undefined) // a start that failed is told by `ready` itself
  return {
    [Symbol.asyncIterator]: () => out.read(),
    initializationResult: () => ready,
    /** Answers when the turn and its commands are over, so the thread never shows a Stop that did not happen. */
    interrupt: async () => {
      const t = turn
      if (!t) return
      t.stopped = true
      t.asks.abort()
      ending = true
      try {
        wire?.notify('session/cancel', { sessionId })
        await t.over.passed
        if (!(await jobs.end())) stop() // something is left: the whole program goes, and the next message starts it again
      } finally {
        ending = false
        next()
      }
    },
    close: () => {
      closed = true
      dropTurn()
      wire?.close()
      out.end()
      stop()
    },
  }
}
