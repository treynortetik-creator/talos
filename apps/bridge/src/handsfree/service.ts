import {
  type FrameOf,
  HANDSFREE_CAP_DEFAULT_USD,
  HANDSFREE_NEXT_MS,
  type HandsfreeNewsT,
  newUlid,
} from '@talos-app/protocol'
import { localDate } from '../clock.ts'
import type { BridgeContext } from '../context.ts'
import { isFleetLead } from '../peer/fleet.ts'
import { keyFileExists, keyPath } from '../secrets/files.ts'
import { readSmallFile } from '../small-file.ts'
import { Call } from './call.ts'
import { type Provider, realtime } from './realtime.ts'
import { SpokenTurns } from './spoken-turns.ts'

const KEY = 'OPENAI_API_KEY'
type Request = FrameOf<'handsfree'>
type Result = Omit<FrameOf<'handsfree.result'>, 'id' | 'v' | 'ts' | 'type' | 'request_id' | 'relay'>
/** `was`: months this total was moved back from, so returning to one starts nothing anew. */
type Month = { month: string; was?: string[]; ms: number; usd: number }
/** No session lasts longer, so one charge never adds more, whatever the clock did. */
const SESSION_MS = 60 * 60_000
const monthNumber = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5))

// One conversation per Mac, bound to the paired device which started it. Replacing a peer preserves this conversation.
export class Handsfree {
  readonly turns: SpokenTurns
  private call?: Call
  private starting = false
  private enabled: boolean
  private cap: number
  private usage: Month
  private lastEnd?: { id: string; why: string }
  private readonly pending = new Set<() => void>()
  constructor(
    private ctx: BridgeContext,
    private provider: Provider = realtime,
    private readKey = () => {
      const r = readSmallFile(keyPath(ctx.paths.home, 'main', KEY), 4096)
      return r.kind === 'data' ? r.text.trim() : ''
    },
  ) {
    this.turns = new SpokenTurns(ctx)
    this.enabled = ctx.store.kvGet('handsfree.enabled') === 'yes'
    this.cap = Number(ctx.store.kvGet('handsfree.cap')) || HANDSFREE_CAP_DEFAULT_USD
    this.usage = { month: '', ms: 0, usd: 0 }
    const saved = ctx.store.kvGet('handsfree.month')
    if (saved)
      try {
        const usage = JSON.parse(saved)
        if (typeof usage?.month === 'string' && Number.isFinite(usage.ms) && Number.isFinite(usage.usd))
          this.usage = usage
      } catch {
        /* damaged usage must not prevent the bridge starting */
      }
  }

  private meter(ms = 0, usd = 0) {
    const month = localDate(this.ctx.clock.now(), this.ctx.config.config.timezone).slice(0, 7)
    const before = this.usage
    // only a later month starts anew: a clock set back frees nothing
    if (month > before.month) this.usage = before.was?.includes(month) ? { ...before, month } : { month, ms: 0, usd: 0 }
    // saved by a clock that was far ahead: take the month it is now and keep the amounts, or it would never end
    else if (monthNumber(before.month) - monthNumber(month) > 1)
      this.usage = { ...before, month, was: [...(before.was ?? []), before.month].slice(-12) }
    this.usage.ms += Math.min(ms, SESSION_MS)
    this.usage.usd += usd
    if (ms || usd || this.usage !== before) this.ctx.store.kvSet('handsfree.month', JSON.stringify(this.usage))
    return this.usage.usd >= this.cap
  }

  private wake() {
    for (const done of this.pending) done()
  }

  private async next(c: Call, after: number) {
    if (!c.news.some((n) => n.n > after)) {
      this.wake() // one long poll, including when the previous socket went away
      await new Promise<void>((resolve) => {
        const done = () => {
          this.pending.delete(done)
          this.ctx.clock.clearTimeout(timer)
          resolve()
        }
        const timer = this.ctx.clock.setTimeout(done, HANDSFREE_NEXT_MS)
        this.pending.add(done)
      })
    }
    return c.news.filter((n) => n.n > after)
  }

  stop(why = 'stop') {
    if (why === 'shutdown') this.turns.stop()
    const c = this.call
    if (!c) return
    this.call = undefined
    this.lastEnd = { id: c.id, why }
    c.close(why)
    this.wake()
  }

  asked(f: FrameOf<'message'>) {
    this.turns.mark(f.thread_id)
    const c = this.call
    if (c && f.device_id === c.device && f.handsfree === c.id) c.asked(f)
  }

  async request(f: Request): Promise<Result> {
    const { ctx } = this
    const full = this.meter()
    const result = (extra: Partial<Result> = {}): Result => ({
      enabled: this.enabled,
      has_key: keyFileExists(ctx.paths.home, 'main', KEY),
      minutes: this.usage.ms / 60000,
      usd: this.usage.usd,
      cap_usd: this.cap,
      ...extra,
    })
    const fail = (problem: string) => result({ problem })
    if (f.action === 'status') return result()
    if (f.action === 'set') {
      if (f.enabled !== undefined) {
        ctx.store.kvSet('handsfree.enabled', f.enabled ? 'yes' : 'no')
        this.enabled = f.enabled
        if (!this.enabled) this.stop('off')
      }
      if (f.cap_usd !== undefined) {
        ctx.store.kvSet('handsfree.cap', String(f.cap_usd))
        this.cap = f.cap_usd
        if (this.meter()) this.call?.limit()
      }
      return result()
    }
    if (!this.enabled) return fail('off')
    if (f.action === 'ask_key') {
      const cfg = ctx.config.config
      if (!ctx.secretCards?.available() || isFleetLead(cfg, cfg.default_thread)) return fail('failed')
      void ctx.secretCards
        .request({
          threadId: cfg.default_thread,
          agentKey: 'main',
          agent: cfg.agent.name,
          name: KEY,
          label: 'OpenAI key',
          reason: 'Hands-free uses this key on your Mac to start a voice conversation.',
        })
        .catch(() => {})
      return result()
    }
    const old = this.call
    const mine = old && old.id === f.session_id && old.device === f.device_id
    if (f.session_id && !mine) return fail(this.lastEnd?.id === f.session_id ? this.lastEnd.why : 'ended')
    const thread = f.thread_id && ctx.config.thread(f.thread_id)
    if (f.action === 'start') {
      if (full) return fail('cap')
      // A page that was reloaded or closed hard starts anew. Another device waits until the first one is done.
      if (this.starting || (old && old.device !== f.device_id)) return fail('busy')
      if (!thread || thread.archived) return fail('chat')
      const key = this.readKey()
      if (!key) return fail('no_key')
      this.starting = true
      try {
        const pass = await this.provider.pass(key)
        if ('problem' in pass) return fail(pass.problem)
        if (pass.pass === key || !pass.pass.startsWith('ek_')) return fail('failed')
        if (!this.enabled || this.call !== old || this.meter()) return fail('ended')
        if (!mine) this.stop()
        const call =
          (mine && old) ||
          new Call(ctx, `hf_${newUlid()}`, f.device_id, thread.id, {
            charge: (ms, usd) => this.meter(ms, usd),
            wake: () => this.wake(),
            end: (why) => this.stop(why),
          })
        this.call = call
        call.prepare(thread.id, f.heard ?? [])
        return result({ session_id: call.id, pass: pass.pass })
      } catch {
        return fail('failed')
      } finally {
        this.starting = false
      }
    }
    if (!mine) return fail('ended')
    switch (f.action) {
      case 'stop':
        this.stop()
        break
      case 'joined': {
        const key = this.readKey()
        if (!key || !f.call_id) return fail('failed')
        try {
          const id = f.call_id
          old.attach(this.provider.connect(key, id), () => this.provider.hangup(key, id))
        } catch {
          return fail('failed')
        }
        break
      }
      case 'wait':
        old.wait(f.yes === true)
        break
      case 'chat':
        if (!f.thread_id) {
          old.say('Which chat did you mean?')
          break
        }
        if (!thread || thread.archived) return fail('chat')
        old.choose(thread.id)
        break
      case 'missed':
        old.say('I missed that. Please say it again.')
        break
      case 'offer':
        if (typeof f.yes === 'boolean') old.offer(f.yes)
        break
      case 'next': {
        old.ping()
        const news: HandsfreeNewsT[] = await this.next(old, f.after ?? 0)
        return result({ news })
      }
    }
    return result()
  }
}
