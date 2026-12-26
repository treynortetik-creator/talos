// What ChatGPT asks its host, put to the owner through the two doors Claude's asks take (sdk-thread/ask-wire.ts), so the same card, proof,
// time limit and withdrawal apply. Only the owner's own yes on a card is a yes, and it is for this one time: Codex's "for this session" and
// "always" are never sent. No card, no answer, a closed card, a lost hub, a request that cannot be shown whole: no. A request of a kind
// not named here throws, which the wire sends as an error.
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import { PERMISSION_OPENS_MAX, type PermissionOpensT, permissionVisibleText, QUOTES } from '@talos-app/protocol'
import { real } from '../guards/rules.ts'
import { type AgentAsks, askCard, type Call, quoted, shownWhole, TOO_LONG } from '../other-agents/cards.ts'
import { lex } from '../permission/explain-lex.ts'
import { NO_ANSWER_YET } from '../permission/question-words.ts'
import { OPENS_TOO_OLD } from '../sdk-thread/owner-card.ts'
import { DECLINED_MESSAGE } from '../sdk-thread/permissions.ts'
import { opensWords } from './place-words.ts'

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : [])

export type AskContext = {
  asks: AgentAsks
  /** Fires when Codex no longer waits: the turn ended, was stopped, or the request was settled. */
  signal: AbortSignal
  folder: string
  /** The person's home folder, for the names of places in it. */
  home: string
  /** Why a yes may not open this place for one command, in words for the agent; null: it may (fence.ts). */
  shut: (path: string, how: 'read' | 'write') => string | null
  /** Why this file is not changed whatever the owner says; null: the owner is asked. */
  notChanged: (path: string) => string | null
  /** The files of a change, from the item that announced it. */
  changes: (itemId: string) => unknown
  /** A line for the thread. */
  tell: (line: string) => void
  /** Words for the agent, into the turn that runs: Codex's no has no room for any. */
  toAgent: (words: string) => Promise<void>
}

/** A change to more files than this is no card but a no: nobody reads that many. */
const MAX_FILES = 8
/** A part of Talos (the server, or the app it serves) is older than the sentence about what a yes opens. */
export const TOO_OLD_LINE =
  'ChatGPT asked for something outside its folder, but a part of your Talos is too old to show you what, so the answer was no. Update Talos and its server.'
export const WIDER_ACCESS_LINE = 'ChatGPT asked for more access than Talos gives, so it did not get it.'

/** Codex runs everything as `/bin/zsh -lc '...'`: the card shows what is inside. Anything that is not exactly that stays as it is. */
function ownCommand(command: string): string {
  const segs = lex(command, () => {})
  const [shell, flag, script, ...more] = segs?.length === 1 ? (segs[0]?.words ?? []) : []
  const plain = more.length === 0 && segs?.[0]?.redirs.length === 0 && segs[0].bodies.length === 0
  if (!plain || !shell || !flag || !script || script.dyn || script.glob || script.brace) return command
  return /^(?:zsh|bash|sh)$/.test(basename(shell.text)) && /^-l?c$/.test(flag.text) ? script.text : command
}

/** One Edit per hunk of a unified diff; null: it does not read as one. */
function editsOf(diff: string): { old_string: string; new_string: string }[] | null {
  const edits: { old_string: string; new_string: string }[] = []
  let hunk: { from: string[]; to: string[] } | null = null
  let last = ''
  const close = () => {
    if (hunk) edits.push({ old_string: hunk.from.join(''), new_string: hunk.to.join('') })
  }
  for (const line of diff.replace(/\n$/, '').split('\n')) {
    if (line.startsWith('@@')) {
      close()
      hunk = { from: [], to: [] }
    } else if (!hunk || !/^[ +\\-]|^$/.test(line)) return null
    else {
      // "\ No newline at end of file": the line before it ends without one
      const [text, side] = line[0] === '\\' ? [null, last] : [`${line.slice(1)}\n`, line[0]]
      for (const lines of [side === '+' ? null : hunk.from, side === '-' ? null : hunk.to])
        if (text !== null) lines?.push(text)
        else lines?.push(lines.pop()?.slice(0, -1) ?? '')
      last = line[0] ?? ''
    }
  }
  close()
  return edits.length > 0 ? edits : null
}

/**
 * One changed file as the calls Claude would make for it, so the card's plain words are the ones people know; null: cannot be shown.
 * Each path is the one that is changed: writing goes to where a link leads, removing and moving take the link itself.
 */
function callsOf(change: Json, folder: string): Call[] | null {
  const { diff } = change
  const kind = obj(change.kind)
  if (typeof change.path !== 'string' || typeof diff !== 'string') return null
  const named = resolve(folder, change.path)
  const path = real(named)
  const itself = join(real(dirname(named)), basename(named))
  if (kind.type === 'add') return [['Write', { file_path: path, content: diff }]]
  if (kind.type === 'delete') return [['Bash', { command: `rm ${quoted(itself)}` }]]
  if (kind.type !== 'update') return null
  const to = typeof kind.move_path === 'string' ? real(resolve(folder, kind.move_path)) : null
  const moved: Call[] = to === null ? [] : [['Bash', { command: `mv ${quoted(itself)} ${quoted(to)}` }]]
  if (moved.length > 0 && diff === '') return moved
  const edits = editsOf(diff)
  if (!edits) return null
  const changed = to === null ? path : itself // a moved file is written at its new place; what the link led to stays
  const edit: Call =
    edits.length === 1
      ? ['Edit', { file_path: changed, ...edits[0] }]
      : ['MultiEdit', { file_path: changed, edits: edits as unknown as Json[] }]
  return [edit, ...moved]
}

/** Codex names no place for a command that wants out of the lock, nor for one it only finds risky: a yes could open the whole Mac. */
export const NAME_THE_PLACES =
  'Ask for the places you need: run it with `sandbox_permissions: "with_additional_permissions"` and name them as full paths in `additional_permissions.file_system`. For a command that stays in your folder, name your folder.'

const UNREADABLE_NAME =
  'The name of one of these places has a quote or a character that cannot be seen, so the owner could misread it. Use a copy with a plain name.'

type No = { no: string }
/** What a yes opens for this one command, for the card (null: nothing its folder does not have), or why the owner is not asked. */
function opens(more: unknown, c: AskContext): PermissionOpensT | null | No {
  if (more === null || more === undefined) return { no: NAME_THE_PLACES }
  const { network, fileSystem } = obj(more)
  if (network && obj(network).enabled !== false) return { no: 'A command never reaches the internet.' }
  const fs = obj(fileSystem)
  const places = { read: new Set<string>(), write: new Set<string>() }
  const wanted: { how: unknown; path: unknown }[] = [
    ...(['read', 'write'] as const).flatMap((how) =>
      (Array.isArray(fs[how]) ? fs[how] : []).map((path) => ({ how, path })),
    ),
    ...list(fs.entries).map((e) => ({ how: e.access, path: obj(e.path).type === 'path' ? obj(e.path).path : null })),
  ]
  for (const { how, path } of wanted) {
    if ((how !== 'read' && how !== 'write') || typeof path !== 'string')
      return { no: 'Name each place as a full path, to read or to write.' }
    const shut = c.shut(path, how)
    if (shut) return { no: `${path}: ${shut}` }
    const at = real(path)
    const name = at.replace(/[\u00a0\u202f]/g, ' ') // macOS writes such a space in the names of its screenshots
    if (permissionVisibleText(name) !== name || name.search(QUOTES) >= 0) return { no: UNREADABLE_NAME }
    if (at !== c.folder) places[how].add(at) // its own folder is open already
  }
  for (const p of places.write) places.read.delete(p)
  const all = (['write', 'read'] as const).flatMap((how) => [...places[how]].map((path) => ({ how, path })))
  if (all.length > PERMISSION_OPENS_MAX) return { no: `Ask for at most ${PERMISSION_OPENS_MAX} places at a time.` }
  if (all.length === 0) return null
  const words = opensWords(all, { home: real(c.home), folder: c.folder })
  return words ?? { no: 'The names of these places are too long to show the owner. Ask for fewer at a time.' }
}

/** One card for one call; true only for the owner's yes. `opened`: what the yes opens, on the card's face. */
async function allowed(
  c: AskContext,
  [tool, input]: Call,
  reason: unknown,
  opened: PermissionOpensT | null = null,
): Promise<boolean> {
  if (c.signal.aborted) return false
  if (!shownWhole([tool, input])) return refused(c, String(input.command ?? input.file_path), TOO_LONG)
  const got = await askCard(c.asks, c.signal, [tool, input], { agent: 'chatgpt', reason, opened })
  if (got.yes) return true
  if (got.message === OPENS_TOO_OLD) c.tell(TOO_OLD_LINE)
  if (got.message !== undefined && got.message !== DECLINED_MESSAGE)
    await refused(c, String(input.command ?? input.file_path), got.message)
  return false
}

/** Why a request got a no, for the agent: the owner's own words, or Talos's. `what`: the start of the command or the file, so it knows which. */
async function refused(c: AskContext, what: string, why: string): Promise<false> {
  const start = [...what].slice(0, 120).join('')
  if (!c.signal.aborted) await c.toAgent(`Talos: your request for ${JSON.stringify(start)} got a no. ${why}`)
  return false
}

async function command(p: Json, c: AskContext): Promise<boolean> {
  // text typed into a program that runs, a way into the network: not what the command alone would show
  if ((p.kind ?? 'command') !== 'command' || p.networkApprovalContext) return false
  if (typeof p.command !== 'string' || p.command.trim() === '') return false
  const opened = opens(p.additionalPermissions, c)
  if (opened && 'no' in opened) return refused(c, ownCommand(p.command), opened.no)
  const own = ownCommand(p.command)
  const elsewhere = typeof p.cwd === 'string' && p.cwd !== c.folder
  return allowed(
    c,
    ['Bash', { command: elsewhere ? `cd ${quoted(p.cwd as string)} && ${own}` : own }],
    p.reason,
    opened,
  )
}

async function fileChange(p: Json, c: AskContext): Promise<boolean> {
  if (p.grantRoot) return false // the whole folder, for the rest of the session
  const files = list(c.changes(String(p.itemId)))
  if (files.length === 0) return false
  const first = String(files[0]?.path)
  if (files.length > MAX_FILES) return refused(c, first, `Change at most ${MAX_FILES} files at a time.`)
  for (const f of files)
    for (const at of [f.path, obj(f.kind).move_path])
      if (typeof at === 'string') {
        const no = c.notChanged(resolve(c.folder, at))
        if (no) return refused(c, at, no)
      }
  const calls = files.map((f) => callsOf(f, c.folder))
  if (calls.includes(null)) return refused(c, first, 'This change cannot be shown to the owner whole. Make it smaller.')
  if (!(calls as Call[][]).flat().every(shownWhole)) return refused(c, first, TOO_LONG)
  for (const call of (calls as Call[][]).flat()) if (!(await allowed(c, call, p.reason))) return false
  return true
}

/** The owner's answers by question id; a question nobody answered is left out. */
async function questions(p: Json, c: AskContext): Promise<Json> {
  const asked = list(p.questions)
  if (c.signal.aborted || asked.some((q) => q.isSecret === true)) return {} // a card is no place for a password
  const input = {
    questions: asked.map((q) => ({
      question: q.question,
      header: q.header,
      multiSelect: false,
      options: list(q.options).map(({ label, description }) => ({ label, description })),
    })),
  }
  const options = { signal: c.signal, toolUseID: `chatgpt-${randomUUID()}` } as Parameters<CanUseTool>[2]
  const got = await c.asks.canUseTool('AskUserQuestion', input, options)
  const answers = got?.behavior === 'allow' ? obj(got.updatedInput?.answers) : {}
  return Object.fromEntries(
    asked.flatMap((q) => {
      const a = answers[String(q.question)]
      return typeof a === 'string' && a !== NO_ANSWER_YET ? [[String(q.id), { answers: [a] }]] : []
    }),
  )
}

async function form(p: Json, c: AskContext): Promise<Json> {
  const no = { action: 'decline', content: null, _meta: null }
  // a tool call dressed as a form: its card would not show what the tool is given
  if (p.mode !== 'form' || obj(p._meta).codex_approval_kind !== undefined || c.signal.aborted) return no
  const request = {
    serverName: String(p.serverName),
    message: String(p.message),
    mode: 'form' as const,
    requestedSchema: obj(p.requestedSchema),
  }
  const got = await c.asks.onElicitation(request, { signal: c.signal, requestId: randomUUID() })
  if (!got) return no
  return { action: got.action, content: (got.action === 'accept' && got.content) || null, _meta: null }
}

const decision = (yes: boolean): Json => ({ decision: yes ? 'accept' : 'decline' })

/** Codex's request and the answer to it. */
export async function answerAsk(method: string, params: unknown, c: AskContext): Promise<Json> {
  const p = obj(params)
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return decision(await command(p, c))
    case 'item/fileChange/requestApproval':
      return decision(await fileChange(p, c))
    case 'item/tool/requestUserInput':
      return { answers: await questions(p, c) }
    case 'mcpServer/elicitation/request':
      return form(p, c)
    case 'item/permissions/requestApproval':
      c.tell(WIDER_ACCESS_LINE)
      return { permissions: {}, scope: 'turn' }
    default:
      throw new Error('not allowed')
  }
}
