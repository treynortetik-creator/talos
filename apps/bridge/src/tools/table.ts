// The one table of agent tools: a record per tool, in the order the bridge lists them. Every list the bridge uses (what a
// headless job or a worker gets, the worker thread lock, which group registers a tool) and every tool's instruction text is
// read from these records. To add a tool: write its record in a file here (define.ts says what a record holds) and add it
// to the array below; nothing else names it. tools/index.ts refuses to start on a record that does not fit
// (toolTableProblems), so the owner finds it in bridge.log.
import { APP_TOOL_RECORDS } from './apps.ts'
import { retryAttachmentTool } from './attachments.ts'
import { browserImportLogins } from './browser-import.ts'
import { card, cardResult } from './card.ts'
import { configPropose, settingsRead } from './config.ts'
import { READ_THREAD_TOOLS, type ToolRecord } from './define.ts'
import { fleetSendTool, fleetStatusTool } from './fleet.ts'
import { handoffTool } from './handoff.ts'
import { talosHelp } from './help.ts'
import { jobSteps } from './job-steps.ts'
import { libraryPinned } from './library-pinned.ts'
import { memoryLookupTool } from './memory-lookup.ts'
import { memoryNoteReadTool } from './memory-note-read.ts'
import { inboxRaw, inboxTriage, setStatus } from './misc.ts'
import { talosModHello, talosModSync } from './mod.ts'
import { noAnswer } from './no-answer.ts'
import { publishPage } from './pages.ts'
import { peerSendTool } from './peer.ts'
import { permissionMode } from './permission-mode.ts'
import { readInboundTool } from './read-inbound.ts'
import { requestSecret } from './request-secret.ts'
import { restartMain } from './restart-main.ts'
import {
  schedulePropose,
  scheduleRerun,
  scheduleRunDone,
  scheduleRunNow,
  scheduleRunStart,
  schedulesList,
} from './schedules.ts'
import { SCREEN_TOOL_RECORDS } from './screen.ts'
import { searchMessages } from './search-messages.ts'
import { attach, reply } from './send.ts'
import { threadSession } from './sessions.ts'
import { sharePage } from './share-page.ts'
import { slackReplyTool, slackWhoamiTool } from './slack.ts'
import { setThreadInstructions } from './thread-instructions.ts'
import { archiveThread, createThread, listThreads, readThread } from './threads.ts'
import { wakeMe } from './wake-me.ts'
import { widgetDelete, widgetList, widgetSave } from './widgets.ts'

/** In the order agents are shown the tools: this order is the order of every list below, and of tools/list. */
export const TOOL_RECORDS: readonly ToolRecord[] = [
  reply,
  attach,
  card,
  cardResult,
  noAnswer,
  setStatus,
  listThreads,
  createThread,
  archiveThread,
  readThread,
  searchMessages,
  inboxTriage,
  inboxRaw,
  talosModHello,
  talosModSync,
  schedulesList,
  schedulePropose,
  scheduleRunStart,
  scheduleRunDone,
  scheduleRerun,
  scheduleRunNow,
  wakeMe,
  jobSteps,
  configPropose,
  settingsRead,
  setThreadInstructions,
  retryAttachmentTool,
  publishPage,
  sharePage,
  widgetSave,
  widgetList,
  widgetDelete,
  libraryPinned,
  talosHelp,
  ...APP_TOOL_RECORDS,
  readInboundTool,
  memoryNoteReadTool,
  memoryLookupTool,
  handoffTool,
  peerSendTool,
  slackReplyTool,
  slackWhoamiTool,
  fleetSendTool,
  fleetStatusTool,
  threadSession,
  restartMain,
  requestSecret,
  permissionMode,
  ...SCREEN_TOOL_RECORDS,
  browserImportLogins,
]

/** The records by name, in table order. */
export const AGENT_TOOLS: Readonly<Record<string, ToolRecord>> = Object.fromEntries(
  TOOL_RECORDS.map((t) => [t.name, t]),
)

const where = (test: (t: ToolRecord) => boolean): readonly string[] => TOOL_RECORDS.filter(test).map((t) => t.name)

/** Tools a scheduled headless job may call. */
export const HEADLESS_BRIDGE_TOOLS = where((t) => t.headless)
/** The tools that take a thread id and must be given the worker's own. */
export const WORKER_THREAD_LOCKED_TOOLS = where((t) => t.locked)

/** What does not fit in the records, for anything the types cannot see. */
export function tableProblems(records: readonly ToolRecord[] = TOOL_RECORDS): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const readers = new Set<string>(READ_THREAD_TOOLS)
  for (const t of records) {
    if (seen.has(t.name)) out.push(`agent tool "${t.name}" is in the table twice`)
    seen.add(t.name)
    if (t.told?.length && typeof t.instructions !== 'string')
      out.push(`agent tool "${t.name}" is told to ${t.told?.join(' and ')} but has no instruction text`)
    if (t.told?.includes('worker') && !t.worker)
      out.push(`agent tool "${t.name}" is told to workers but workers do not get it`)
    if ('thread' in t && t.thread === 'read' && !readers.has(t.name))
      out.push(
        `agent tool "${t.name}" is labelled as reading a thread but is not in READ_THREAD_TOOLS (tools/define.ts)`,
      )
  }
  for (const n of READ_THREAD_TOOLS)
    if (!seen.has(n)) out.push(`READ_THREAD_TOOLS names "${n}", which is not in the table`)
  return out
}
