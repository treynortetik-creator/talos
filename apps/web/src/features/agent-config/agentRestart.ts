// One restart request per client (#2452). Restart agent in Settings, the Restart button in the thread banner, on Home and in Health all
// share it, so a restart started in one place shows as running in all of them, cannot be sent twice, and is not lost when the screen
// that started it is left. It sends the signed `agent.recover`, waits for the Mac's answer, and follows the agent until it is back.
// Bound once per client by ClientProvider (bindAgentRestart); the timers end with the client.
import {
  type AgentRecoverActionT,
  type FrameOf,
  HELPER_RESTART_BUSY_TEXT,
  HELPER_RESTART_TEXT,
  newUlid,
} from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { type TalosClient, TalosClientError, useTalosClient } from '../../lib/client.ts'
import { capital, type HostWords } from '../../lib/hostWords.ts'
import { connectionRefusal } from '../threads/manage/useThreadPatch.ts'

export const recoverOfflineText = (w: HostWords) =>
  `${w.offline} Recovery needs ${w.app} running; try again when it's back.`
const noAnswerText = (w: HostWords) => `${capital(w.computer)} did not answer. Check that it is awake and try again.`
export const WAIT_MS = 30_000
/** A restart that has not brought the agent back by then: longer than the two minutes the Mac keeps between restarts. */
export const BACK_WAIT_MS = 150_000
/** A connected agent that drops this soon after the Mac took a restart is being restarted; later, it dropped for another reason. */
export const DROP_WAIT_MS = 120_000
/** A reconnected agent says how it is a moment later; one in a terminal window on a Mac never does, and counts as back after this. */
const BACK_SETTLE_MS = 5_000
export const BACK_TEXT = 'The agent is back.'
export const NOT_THERE_TEXT = 'This build cannot send that.'

/** Refusals that are true for two minutes only: the Mac's, and the relay's own before the Mac is asked. */
const WAIT_TEXTS: readonly string[] = [HELPER_RESTART_TEXT.too_soon, HELPER_RESTART_BUSY_TEXT]
export const isWaitText = (text: string) => WAIT_TEXTS.includes(text)

/** `action`: what was asked, so the Restart beside a notice never shows the end of a Stop or Start sent from Settings. */
export type RestartOutcome = { ok: boolean; text: string; action?: AgentRecoverActionT }
export type RestartView = {
  /** A request is on its way to the Mac and no answer has come. */
  pending: AgentRecoverActionT | null
  /** The Mac is restarting a disconnected agent: until it is back, or has taken too long. */
  restarting: boolean
  /** A tap came while a restart was already under way. */
  againSaid: boolean
  outcome: RestartOutcome | null
}
const IDLE: RestartView = { pending: null, restarting: false, againSaid: false, outcome: null }

/** What the caller knows that the controller does not: why a send cannot work now, and the words of this computer. */
export type RestartAsk = {
  action: AgentRecoverActionT
  block: 'link' | 'mac' | null
  viaHelper: boolean
  words: HostWords
  offlineLine: string
}

class AgentRestart {
  readonly view: StoreApi<RestartView> = createStore<RestartView>(() => IDLE)
  private waiting: { id: string; action: AgentRecoverActionT; timer: unknown; disconnected: boolean } | null = null
  /** The restart the Mac took while the agent was connected (stuck): its id, and when. Its drop is then the restart; its refusal, no restart. */
  private sent: { id: string; at: number } | null = null
  private backTimer: unknown = null
  /** Runs while the agent is connected and has not said how it is (see `followBack`). */
  private settleTimer: unknown = null
  /** The restart the Mac last took: a refusal it sends later (the bridge follows the Mac's own check) still ends the wait. */
  private lastSent: string | null = null
  private words: HostWords | null = null
  /** For the two moments an old outcome goes: the agent came back, or a later drop. */
  private outcomeAt = 0
  private tooSoonTimer: unknown = null
  private wasBack: boolean
  private wasUp: boolean
  private readonly off: Array<() => void> = []

  constructor(private readonly client: TalosClient) {
    this.wasBack = this.back()
    this.wasUp = client.store.getState().presence.bridge_online
    this.off.push(
      client.onFrame('agent.recover.result', (f) => this.result(f)),
      client.store.subscribe(() => this.presence()),
    )
  }

  dispose(): void {
    for (const o of this.off.splice(0)) o()
    if (this.waiting) this.clear(this.waiting.timer)
    this.clear(this.backTimer)
    this.clear(this.settleTimer)
    this.clear(this.tooSoonTimer)
    this.waiting = null
    this.backTimer = null
    this.settleTimer = null
    this.tooSoonTimer = null
    this.sent = null
    this.lastSent = null
    this.view.setState(IDLE, true)
  }

  private clear(h: unknown): void {
    if (h !== null && h !== undefined) clearTimeout(h as ReturnType<typeof setTimeout>)
  }
  private set(p: Partial<RestartView>): void {
    if (p.outcome) this.outcomeAt = Date.now()
    if (p.outcome !== undefined) this.expireTooSoon(p.outcome)
    this.view.setState(p)
  }

  /** "Give it two minutes" stops being true while the agent stays away: then the advice to restart it comes back. */
  private expireTooSoon(o: RestartOutcome | null): void {
    this.clear(this.tooSoonTimer)
    this.tooSoonTimer = o && isWaitText(o.text) ? setTimeout(() => this.set({ outcome: null }), DROP_WAIT_MS) : null
  }

  /** Connected again, and not only to say that it is stopped, still starting, or waiting for something. */
  private back(): boolean {
    const s = this.client.store.getState()
    return (
      s.connection === 'online' &&
      s.presence.bridge_online &&
      s.presence.main !== 'stopped' &&
      s.presence.main !== 'signin' &&
      s.presence.main !== 'starting' &&
      s.presence.main !== 'waiting'
    )
  }

  /** Says that the agent is back once it is: at once when it says it runs, after a moment when it says nothing about itself. */
  private followBack(): void {
    const follows = this.waiting?.disconnected || this.view.getState().restarting
    const back = follows && this.back()
    if (back && this.client.store.getState().presence.main === undefined) {
      this.settleTimer ??= setTimeout(() => this.sayBack(), BACK_SETTLE_MS)
      return
    }
    this.clear(this.settleTimer)
    this.settleTimer = null
    if (back) this.sayBack()
  }

  private sayBack(): void {
    this.settleTimer = null
    if (this.waiting?.disconnected) this.finish({ ok: true, text: BACK_TEXT }) // it came back by itself while the request was still on its way
    if (this.view.getState().restarting) this.endRestarting({ ok: true, text: BACK_TEXT })
  }

  private finish(o: RestartOutcome): void {
    const action = this.waiting?.action
    if (this.waiting) this.clear(this.waiting.timer)
    this.waiting = null
    this.set({ pending: null, outcome: { action, ...o } })
  }

  private endRestarting(o: RestartOutcome): void {
    this.clear(this.backTimer)
    this.backTimer = null
    this.set({ restarting: false, againSaid: false, outcome: { action: 'restart', ...o } })
  }

  private startRestarting(): void {
    this.sent = null
    this.set({ outcome: null, restarting: true })
    this.clear(this.backTimer)
    const w = this.words
    const slow = `The agent has not come back yet. Open Talos on ${w?.computer ?? 'your computer'} to see what it is waiting for, or try again.`
    this.backTimer = setTimeout(() => this.endRestarting({ ok: false, text: slow }), BACK_WAIT_MS)
    this.followBack()
  }

  private presence(): void {
    const s = this.client.store.getState()
    this.followBack()
    if (!s.presence.bridge_online && this.sent !== null) {
      if (Date.now() - this.sent.at < DROP_WAIT_MS) this.startRestarting()
      this.sent = null
    }
    this.dropOld(s.presence.bridge_online)
  }

  /**
   * An outcome is true for its own moment only, and this one outlives the page that showed it. A failure goes when the agent comes
   * back; whatever was said before goes when the agent drops, except a refusal or failure just said (a refused restart, then the drop).
   */
  private dropOld(up: boolean): void {
    const cameBack = this.back() && !this.wasBack
    const dropped = !up && this.wasUp
    this.wasBack = this.back()
    this.wasUp = up
    const { pending, restarting, outcome } = this.view.getState()
    if (!outcome || pending || restarting) return
    const old = outcome.ok || Date.now() - this.outcomeAt >= DROP_WAIT_MS
    if ((cameBack && !outcome.ok) || (dropped && old)) this.set({ outcome: null })
  }

  private result(f: FrameOf<'agent.recover.result'>): void {
    const w = this.waiting
    if (w?.id !== f.control_id) {
      // the Mac refused a restart it had first said it took (the bridge follows the Mac's own check): that agent is not being restarted
      if (!f.ok && this.lastSent === f.control_id) {
        this.lastSent = null
        this.sent = null
        if (this.view.getState().restarting) this.endRestarting({ ok: false, text: f.text })
        else this.set({ outcome: { ok: false, text: f.text, action: 'restart' } })
      }
      return
    }
    if (f.ok && w.disconnected) {
      this.clear(w.timer)
      this.waiting = null
      this.set({ pending: null })
      this.startRestarting()
    } else {
      if (f.ok && w.action === 'restart') {
        this.sent = { id: f.control_id, at: Date.now() }
        this.lastSent = f.control_id
      }
      this.finish({ ok: f.ok, text: f.text })
    }
  }

  async run(a: RestartAsk): Promise<void> {
    const v = this.view.getState()
    if (v.pending) return // never disabled while waiting: a disabled control drops keyboard focus on some phones
    if (v.restarting) {
      this.set({ againSaid: true })
      return
    }
    this.words = a.words
    this.set({ outcome: null })
    const { block, viaHelper, words } = a
    if (block === 'link' || (block === 'mac' && !viaHelper) || !this.client.sendOwnerFrame) {
      const text = block === 'link' ? a.offlineLine : block === 'mac' ? recoverOfflineText(words) : NOT_THERE_TEXT
      this.set({ outcome: { ok: false, text, action: a.action } })
      return
    }
    const send = this.client.sendOwnerFrame.bind(this.client)
    const control_id = newUlid()
    this.set({ pending: a.action })
    this.waiting = {
      id: control_id,
      action: a.action,
      disconnected: viaHelper,
      timer: setTimeout(() => this.finish({ ok: false, text: noAnswerText(words) }), WAIT_MS),
    }
    try {
      await send({ type: 'agent.recover', control_id, action: a.action })
    } catch (e) {
      const text =
        connectionRefusal(e) ??
        (e instanceof TalosClientError && e.code === 'mac_offline'
          ? recoverOfflineText(words)
          : e instanceof TalosClientError && e.message
            ? e.message
            : `Couldn’t reach ${words.computer}. Nothing was changed.`)
      if (this.waiting?.id === control_id) this.finish({ ok: false, text })
    }
  }
}

const controllers = new WeakMap<TalosClient, AgentRestart>()
function controllerFor(client: TalosClient): AgentRestart {
  let c = controllers.get(client)
  if (!c) {
    c = new AgentRestart(client)
    controllers.set(client, c)
  }
  return c
}

export const controllerForTests = controllerFor

/** ClientProvider's binding: the restart (made when a place first asks for it) lives as long as the client does. */
export function bindAgentRestart(client: TalosClient): () => void {
  return () => {
    controllers.get(client)?.dispose()
    controllers.delete(client)
  }
}

/** The one restart of this client: what every place shows, and the way to ask for it. */
export function useAgentRestart(): RestartView & { run: (a: RestartAsk) => Promise<void> } {
  const client = useTalosClient()
  const c = controllerFor(client)
  const view = useSyncExternalStore(c.view.subscribe, c.view.getState, c.view.getState)
  return { ...view, run: (a) => c.run(a) }
}
