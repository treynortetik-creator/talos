import { MAIN_RESTART } from '@talos-app/protocol'
import type { SdkMessage } from '../sdk-thread/port.ts'

/** The owner's line, once, when Claude has been unreachable for API_DOWN_NOTICE_S. Plain words; no cause the log could shape. */
export const API_UNREACHABLE_LINE =
  "Can't reach Claude from this computer, so your message is waiting. It will go when Claude is back; check the internet connection or any firewall."

/** How long Claude stays unreachable before the owner is told (#1786). */
export const API_DOWN_NOTICE_S = 60

export class MainStreamWatch {
  /** Wall-clock ms of the first connection failure the SDK is retrying, while Claude has not answered since. */
  private apiDownSince: number | undefined
  private apiTold = false
  private lastEvent = 0
  private lastOutput: number | undefined
  private stage: 'blank' | 'working' | 'thinking' | 'tool' = 'blank'
  begin(now: number) {
    this.lastEvent = now
    this.stage = 'blank'
  }
  /**
   * The SDK's `api_retry` with no HTTP status is a connection error (a timeout, a refused or dropped connection): Claude is not reachable.
   * A status (a 529, a 500) is the server answering, so it is not this. Any output from Claude ends it. True when the state changed.
   */
  api(msg: SdkMessage, wall: number): boolean {
    if (msg.type === 'system' && msg.subtype === 'api_retry') {
      const status = (msg as { error_status?: unknown }).error_status
      if (status !== null && status !== undefined) return false
      if (this.apiDownSince !== undefined) return false
      this.apiDownSince = wall
      return true
    }
    if (this.apiDownSince === undefined || !['stream_event', 'assistant', 'user', 'result'].includes(msg.type))
      return false
    this.apiDownSince = undefined
    this.apiTold = false
    return true
  }
  get apiDown(): boolean {
    return this.apiDownSince !== undefined
  }
  /** True once per outage, when it has lasted API_DOWN_NOTICE_S. */
  apiNoticeDue(wall: number): boolean {
    if (this.apiDownSince === undefined || this.apiTold || wall - this.apiDownSince < API_DOWN_NOTICE_S * 1000)
      return false
    this.apiTold = true
    return true
  }
  event(msg: SdkMessage, now: number, wall: number) {
    if (!['stream_event', 'assistant', 'user', 'result', 'tool_progress'].includes(msg.type)) return false
    this.lastEvent = now
    this.lastOutput = wall
    const event = msg.event as { content_block?: { type?: string }; delta?: { type?: string } } | undefined
    const content = (msg.message as { content?: Array<{ type?: string }> } | undefined)?.content
    const kind =
      event?.content_block?.type ?? event?.delta?.type ?? (Array.isArray(content) ? content.at(-1)?.type : undefined)
    if (kind === 'thinking' || kind === 'thinking_delta' || kind === 'signature_delta') this.stage = 'thinking'
    else if (kind === 'tool_use' || kind === 'input_json_delta') this.stage = 'tool'
    else if (kind === 'tool_result') this.stage = 'blank'
    else if (kind || msg.type === 'assistant') this.stage = 'working'
    return true
  }
  stalled(busy: boolean, now: number, wall: number, oldest: number | undefined) {
    if (this.apiDownSince !== undefined) return false // the cause is known: the notice for it replaces "not answering"
    if (
      oldest !== undefined &&
      wall - oldest >= MAIN_RESTART.unseen_s * 1000 &&
      (this.lastOutput === undefined ||
        (this.lastOutput <= oldest && wall - this.lastOutput >= MAIN_RESTART.unseen_quiet_s * 1000))
    )
      return true
    if (!busy || this.stage === 'tool') return false
    const threshold =
      this.stage === 'blank'
        ? MAIN_RESTART.model_stall_blank_s
        : this.stage === 'thinking'
          ? MAIN_RESTART.model_stall_thinking_s
          : MAIN_RESTART.model_stall_s
    return now - this.lastEvent >= threshold
  }
}
