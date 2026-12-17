import { MAIN_RESTART } from '@talos-app/protocol'
import type { SdkMessage } from '../sdk-thread/port.ts'
import { type ConnectFn, type ReachInput, ReachProbe } from './api-reach.ts'

/** The owner's line, once, when Claude has been unreachable for API_DOWN_NOTICE_S. Plain words; no cause the log could shape. */
export const API_UNREACHABLE_LINE =
  "Can't reach Claude from this computer, so your message is waiting. It will go when Claude is back; check the internet connection or any firewall."

/** How long Claude stays unreachable before the owner is told (#1786). */
export const API_DOWN_NOTICE_S = 60

export class MainStreamWatch {
  /** Wall-clock ms of the first connection failure the SDK is retrying, while Claude has not answered since. */
  private apiDownSince: number | undefined
  private apiTold = false
  /** The mark came from the connect check (api-reach.ts), not from the SDK: a later successful connect may take it back. */
  private apiProbed = false
  /** Output ended a mark only the connect check made: the check is wrong on this machine (taken once by `probeWrong`). */
  private probeDropped = false
  private probe: ReachProbe | undefined
  private lastEvent = 0
  /** The outage was in force at the last look, so the next look is the first after it cleared (#1786). */
  private wasDown = false
  /** When the outage was seen to clear (both clocks): the stuck rules count from here, not from the turn's start. */
  private clearedAt: { now: number; wall: number } | undefined
  private lastOutput: number | undefined
  private stage: 'blank' | 'working' | 'thinking' | 'tool' = 'blank'
  begin(now: number) {
    this.lastEvent = now
    this.stage = 'blank'
    this.clearedAt = undefined
    this.probe?.reset()
  }
  /**
   * The SDK's `api_retry` with no HTTP status is a connection error (a timeout, a refused or dropped connection): Claude is not reachable.
   * A status (a 529, a 500) is the server answering, so it is not this, and it ends an outage already started. Any output from Claude ends it. True when the state changed.
   */
  api(msg: SdkMessage, wall: number): boolean {
    if (msg.type === 'system' && msg.subtype === 'api_retry') {
      const status = (msg as { error_status?: unknown }).error_status
      if (status !== null && status !== undefined) {
        // a status (a 529, a 500) is the server answering: Claude is reachable, so an outage already marked (by the SDK or by the connect check) ends
        if (this.apiDownSince === undefined) return false
        this.apiDownSince = undefined
        this.apiTold = false
        this.apiProbed = false
        return true
      }
      if (this.apiDownSince !== undefined) {
        const wasProbe = this.apiProbed
        this.apiProbed = false // the SDK now says the same: Main itself reports it, so only Claude's own output ends it
        return wasProbe // the file loses its api_source line
      }
      this.apiDownSince = wall
      return true
    }
    const output = ['stream_event', 'assistant', 'user', 'result'].includes(msg.type)
    if (this.apiDownSince === undefined || !(output || (this.apiProbed && msg.type === 'tool_progress'))) return false
    // only what needed the API proves the check wrong: a streamed event, or an assistant message that is not an error. A local tool
    // result, tool progress or the result of an interrupt ends the mark but says nothing about the connection.
    if (this.apiProbed && (msg.type === 'stream_event' || (msg.type === 'assistant' && !('error' in msg))))
      this.probeDropped = true
    this.apiDownSince = undefined
    this.apiTold = false
    this.apiProbed = false
    return true
  }
  /** Drops any connect check in flight and starts its silence again. */
  resetProbe() {
    this.probe?.reset()
  }
  /** True once after output ended a mark only the connect check made: that check is wrong here and should not run again. */
  probeWrong(): boolean {
    const v = this.probeDropped
    this.probeDropped = false
    return v
  }
  /** The connect check failed: unreachable from now, unless the SDK said so already (its earlier time stays). True when the state changed. */
  probeDown(wall: number): boolean {
    if (this.apiDownSince !== undefined) return false
    this.apiDownSince = wall
    this.apiProbed = true
    return true
  }
  /** The connect check succeeded, or output arrived: takes back only a mark the check made. True when the state changed. */
  probeUp(): boolean {
    if (!this.apiProbed || this.apiDownSince === undefined) return false
    this.apiDownSince = undefined
    this.apiTold = false
    this.apiProbed = false
    return true
  }
  /**
   * One connect check (api-reach.ts) and what it means: a failure marks unreachable, a success takes back only that mark, and a
   * turn that ended with nothing heard takes it back too. `still` says the turn is still open when the answer arrives. True when the state changed.
   */
  async reachCheck(
    connect: ConnectFn,
    i: Omit<ReachInput, 'lastOutput'>,
    still: () => boolean,
    wall: () => number,
  ): Promise<boolean> {
    if (!i.outstanding && this.probeUp()) return true
    this.probe ??= new ReachProbe(connect)
    const r = await this.probe.check({ ...i, lastOutput: this.lastEvent })
    if (!r || (r === 'down' && !still())) return false
    return r === 'down' ? this.probeDown(wall()) : this.probeUp()
  }
  get apiDown(): boolean {
    return this.apiDownSince !== undefined
  }
  /** Who marked it: `probe` when only the connect check did. */
  get apiSource(): 'main' | 'probe' {
    return this.apiProbed ? 'probe' : 'main'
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
    this.probe?.reset()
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
    if (this.apiDownSince !== undefined && !this.apiProbed) {
      // Main's own connection error is a real outage: the notice for it replaces "not answering", and the owner has nothing to do.
      // A mark only the connect check made may be wrong on this machine, so a real stuck still raises on its own timer (#2022).
      this.wasDown = true
      return false
    }
    if (this.wasDown && this.apiDownSince === undefined) {
      // the outage just ended: Main was not at fault for the silence, so its stuck clock starts over from here (#1786)
      this.wasDown = false
      this.clearedAt = { now, wall }
    }
    // the age of an unread message counts from the clear, but what Main printed since the message still protects it
    const from = oldest !== undefined && this.clearedAt ? Math.max(oldest, this.clearedAt.wall) : oldest
    if (this.clearedAt) now -= Math.max(0, this.clearedAt.now - this.lastEvent) // the silence counts from the clear
    if (
      oldest !== undefined &&
      from !== undefined &&
      wall - from >= MAIN_RESTART.unseen_s * 1000 &&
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
