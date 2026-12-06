import { MAIN_RESTART } from '@talos-app/protocol'
import type { SdkMessage } from '../sdk-thread/port.ts'

export class MainStreamWatch {
  private lastEvent = 0
  private lastOutput: number | undefined
  private stage: 'blank' | 'working' | 'thinking' | 'tool' = 'blank'
  begin(now: number) {
    this.lastEvent = now
    this.stage = 'blank'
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
