import type { SessionInventoryT } from '@talos-app/protocol'
import { realClock } from '../clock.ts'
import { setMcpOff } from '../mcp-off.ts'
import { inventoryFromSdkCommands } from '../sdk-thread/command-inventory.ts'
import type { SdkContextUsage, SdkQuery } from '../sdk-thread/port.ts'
import type { RemoteControl } from '../sdk-thread/remote-control.ts'
import { bounded } from '../sdk-thread/runner-util.ts'
import { answerSlash, slashSeat } from '../sdk-thread/slash.ts'
import type { SlashReply } from '../sdk-thread/slash-reply.ts'
import { askSupportedModels } from '../sdk-thread/supported-models.ts'
import { commandsOfMessage } from '../session/sdk-main-inventory.ts'
import type { MainMcpSignIn } from './main-sdk-mcp.ts'
import type { MainMcpList } from './main-sdk-mcp-list.ts'

/** What MainSdkHost hands a typed command (main-sdk.ts): its seat's state now, how to send a line, and the pieces that answer it. */
export type MainCommandHost = {
  state: () => 'running' | 'idle' | 'off'
  send: (line: string) => boolean
  reply: SlashReply
  settings: Parameters<typeof slashSeat>[4]
  home: () => string
  mcp: MainMcpSignIn
  mcpList: MainMcpList
  /** The tool servers left out of Main's starts (main-sdk-skip.ts): reconnecting or enabling one clears the record. */
  skip: { read(): { names: string[] } | null; clear(): void }
  /** Fits `/context` to the window Main's context file still holds. */
  fit?: (u: SdkContextUsage) => SdkContextUsage
  remote: RemoteControl
}

/** A slash command typed on the phone for Main: answered by the same rules as an SDK thread's (slash.ts), with this query as the seat. */
export function answerMainCommand(h: MainCommandHost, active: SdkQuery, text: string, at?: number) {
  const rec = {
    get state() {
      return h.state()
    },
    initCommands: [] as string[],
    q: active,
    get mcpSkip() {
      return h.skip.read()
    },
    set mcpSkip(v: { names: readonly string[] } | null) {
      if (v === null) h.skip.clear()
    },
  }
  const seat = slashSeat(
    rec,
    (p, ms) => bounded(realClock, p, ms ?? 15_000),
    (line) => h.state() === 'idle' && h.send(line),
    h.reply,
    h.settings,
    {
      keepToggle: (name, enabled) => setMcpOff(h.home(), name, !enabled),
      home: h.home(),
      signIn: h.mcp.seat(),
      remote: h.remote,
      ...(h.fit ? { fit: h.fit } : {}),
    },
  )
  return h.mcpList.after(active, text, h.mcp.after(active, text, answerSlash(seat, text, { owner: true, at })))
}

/**
 * The commands the live query reports (and the models its Claude Code supports), handed to `keep` for the phone (sdk-main-inventory.ts), unless a newer list or another child
 * came first. The relay and the phone hold the last list they were sent, so when the fetch fails and this child has `shared` none
 * yet, the fixed built-ins go out: the list of the child before it must not stay in the picker (#2030).
 */
export async function shareMainCommands(
  q: SdkQuery,
  msg: Parameters<typeof commandsOfMessage>[1],
  h: {
    current: () => boolean
    wallMs: () => number
    keep: (inventory: SessionInventoryT) => void
    shared: () => boolean
    audit: (event: string) => void
  },
) {
  const keep = (
    list: Parameters<typeof inventoryFromSdkCommands>[0],
    supported?: Awaited<ReturnType<typeof askSupportedModels>>,
  ) => h.keep(inventoryFromSdkCommands(list, new Date(h.wallMs()).toISOString(), supported))
  const within = <T>(p: Promise<T>) => bounded(realClock, p, 15_000)
  try {
    const [list, supported] = await Promise.all([commandsOfMessage(q, msg, within), askSupportedModels(q, within)])
    if (h.current()) keep(list, supported)
  } catch {
    h.audit('main_commands_share_failed')
    if (h.current() && !h.shared()) keep([])
  }
}
