import type { Frame, FrameType } from '@talos-app/protocol'
import { waitScale } from './frame-utils.ts'

export type RecordedFrame<D extends string = string> = {
  n: number
  direction: D
  frame: Frame
  /** The object exactly as JSON.parse'd from the wire (use this for signature checks). */
  raw: Record<string, unknown>
  text: string
}

export type ExpectOptions = {
  timeoutMs?: number
  direction?: string
  since?: number
  /** The wait is itself the assertion ("no such frame within N ms"): do not scale the budget. */
  exact?: boolean
  /**
   * The request this frame answers: the frame that was sent, or its request_id or control_id. An error frame about that request
   * then fails the wait at once with the error's words, instead of when the time is up. The id alone only works when this recorder
   * saw the request too (`FakeApp.sendRaw` records nothing: pass the frame).
   */
  answerTo?: string | { id?: unknown }
}

const errorText = (raw: Record<string, unknown>) => `${raw.code ?? '?'}: ${raw.message ?? ''}`

/** Records frames and lets tests await one (`expectFrame`), whether it already arrived or arrives later. */
export class Recorder<D extends string = string> {
  readonly frames: RecordedFrame<D>[] = []
  private waiters: Array<{
    match: (r: RecordedFrame<D>) => boolean
    resolve: (r: RecordedFrame<D>) => void
    refused: (r: RecordedFrame<D>) => boolean
    reject: (r: RecordedFrame<D>) => void
  }> = []

  record(direction: D, raw: Record<string, unknown>, text: string): RecordedFrame<D> {
    const r: RecordedFrame<D> = { n: this.frames.length, direction, frame: raw as unknown as Frame, raw, text }
    this.frames.push(r)
    for (const w of [...this.waiters]) {
      if (w.match(r)) {
        this.waiters = this.waiters.filter((x) => x !== w)
        w.resolve(r)
      } else if (w.refused(r)) {
        this.waiters = this.waiters.filter((x) => x !== w)
        w.reject(r)
      }
    }
    return r
  }

  /** Whether `r` is an error frame about `request` (an error names the request's frame id in `ref`). */
  private isErrorAbout(r: RecordedFrame<D>, request: string | { id?: unknown }): boolean {
    const ref = r.raw.ref
    if (r.frame.type !== 'error' || typeof ref !== 'string') return false
    if (typeof request !== 'string') return request.id === ref
    return this.frames.some((q) => q.raw.id === ref && (q.raw.request_id === request || q.raw.control_id === request))
  }

  of<T extends FrameType>(type: T, direction?: D): Array<Extract<Frame, { type: T }>> {
    return this.frames
      .filter((r) => r.frame.type === type && (direction === undefined || r.direction === direction))
      .map((r) => r.frame as Extract<Frame, { type: T }>)
  }

  expectFrame<T extends FrameType>(
    type: T,
    predicate: (f: Extract<Frame, { type: T }>, r: RecordedFrame<D>) => boolean = () => true,
    opts: ExpectOptions & { direction?: D } = {},
  ): Promise<Extract<Frame, { type: T }>> {
    const match = (r: RecordedFrame<D>) =>
      r.frame.type === type &&
      (opts.direction === undefined || r.direction === opts.direction) &&
      r.n >= (opts.since ?? 0) &&
      predicate(r.frame as Extract<Frame, { type: T }>, r)
    const existing = this.frames.find(match)
    if (existing) return Promise.resolve(existing.frame as Extract<Frame, { type: T }>)
    const { answerTo } = opts
    const refused = (r: RecordedFrame<D>) =>
      answerTo !== undefined && r.n >= (opts.since ?? 0) && this.isErrorAbout(r, answerTo)
    const refusal = (r: RecordedFrame<D>) =>
      new Error(`no ${type} frame: the request was answered with an error, ${errorText(r.raw)}`)
    const early = this.frames.find(refused)
    if (early) return Promise.reject(refusal(early))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.waiters = this.waiters.filter((w) => w !== waiter)
          const errors = this.frames.filter((r) => r.frame.type === 'error').map((r) => errorText(r.raw).slice(0, 160))
          reject(
            new Error(
              `timed out waiting for ${type} frame (${this.frames.length} frames seen: ${this.summary()}${errors.length ? `; error frames: ${errors.join(' | ')}` : ''})`,
            ),
          )
        },
        (opts.timeoutMs ?? 3000) * (opts.exact ? 1 : waitScale()),
      )
      const waiter = {
        match,
        resolve: (r: RecordedFrame<D>) => {
          clearTimeout(timer)
          resolve(r.frame as Extract<Frame, { type: T }>)
        },
        refused,
        reject: (r: RecordedFrame<D>) => {
          clearTimeout(timer)
          reject(refusal(r))
        },
      }
      this.waiters.push(waiter)
    })
  }

  /** Resolves after `ms` if NO matching frame arrives (and none already did). For "must not happen" assertions. */
  async expectNoFrame<T extends FrameType>(
    type: T,
    predicate: (f: Extract<Frame, { type: T }>) => boolean = () => true,
    ms = 200,
    opts: { direction?: D; since?: number } = {},
  ): Promise<void> {
    const hit = (r: RecordedFrame<D>) =>
      r.frame.type === type &&
      (opts.direction === undefined || r.direction === opts.direction) &&
      r.n >= (opts.since ?? 0) &&
      predicate(r.frame as Extract<Frame, { type: T }>)
    if (this.frames.some(hit)) throw new Error(`unexpected ${type} frame was recorded`)
    await new Promise((r) => setTimeout(r, ms))
    if (this.frames.some(hit)) throw new Error(`unexpected ${type} frame arrived`)
  }

  get length() {
    return this.frames.length
  }

  summary(): string {
    return this.frames.map((r) => `${r.direction}:${r.frame.type}`).join(', ')
  }
}
