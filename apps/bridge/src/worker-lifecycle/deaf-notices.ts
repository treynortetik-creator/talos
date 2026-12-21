// The deaf-thread alarm's steps and lines for one supervisor (the Mac's WorkerDeaf.swift): what a run's notice, Needs you and recovery do
// to the thread (one line in, the `needs_you` flag, the audit), fed by the refused pointer (`pointer`) and by a look at the pane while a
// run is on (`tick`). The clock itself is deaf-watch.ts.

import { NEEDS_YOU_UNTYPEABLE } from '@talos-app/protocol'
import { mainHandledSince } from '../router/deaf.ts'
import { deafRead } from '../supervisor/deaf-look.ts'
import { detectPrompt } from '../supervisor/dialog-reader.ts'
import { NOTICE_FALLBACK_THREAD } from '../supervisor/notices.ts'
import { liveDialog, stripEscapes } from '../supervisor/screen.ts'
import { type DeafLook, type DeafStep, isDeaf } from './deaf-watch.ts'
import {
  DEAF_BACK_KIND,
  forgetNoticeRecord,
  lines,
  type NoticeDeps,
  type NoticeRuntime,
  type NoticeSlot,
  noticeSuppressed,
  readNotices,
  resetSlot,
  writeNotices,
} from './worker-notices.ts'
import type { WorkerRuntime } from './worker-types.ts'

type Send = (id: string, slot: NoticeSlot, kind: string, text: string) => void

/** Posts tried for one run's owner alert before it gives up on it (the owner still has Needs you in the app, and the log says it stopped). */
const ALERT_TRIES = 3

/** Seconds before a clearly failed owner alert is posted again: the Mac's deafAlertRetry (WorkerManager.swift), not notice_retry_s. */
export const DEAF_ALERT_RETRY_S = 60

export class DeafNotices {
  constructor(
    private readonly d: NoticeDeps,
    private readonly send: Send,
    /** A background post, held so that `settled()` waits for it. */
    private readonly track: (p: Promise<void>) => void,
  ) {}

  /** Each tick: a line that failed clearly is tried again once notice_retry_s has passed. */
  retry(id: string, r: NoticeRuntime): void {
    if (r.deafLine) this.send(id, r.deafNotice, NEEDS_YOU_UNTYPEABLE, r.deafLine)
    if (r.deafBackLine) this.send(id, r.deafBack, DEAF_BACK_KIND, r.deafBackLine)
  }

  /** One look at the owed pointer: typed (typing works), refused by the guard (`refusedBy`: its pane), or neither (the streak breaks). */
  pointer(
    id: string,
    r: NoticeRuntime,
    delivered: boolean,
    refusedBy: { lastKeyRefusal?(): { why: string } | null } | null,
  ): void {
    const why = refusedBy ? (refusedBy.lastKeyRefusal?.()?.why ?? null) : null
    if (delivered) {
      r.deaf.pointerNotRefused()
      this.steps(id, r, r.deaf.end())
    } else if (isDeaf(why)) {
      const wall = this.d.wallS()
      r.deaf.countRefusal(wall)
      this.steps(id, r, [...r.deaf.observe(true, this.d.now(), wall), ...r.deaf.pointerRefused(wall)])
    } else r.deaf.pointerNotRefused() // any other reason breaks the streak and starts no run
  }

  /**
   * Each tick on a live pane. While a run is on (or its back line is waiting) the pane is read ONCE: a clear stretch ends the run, a
   * deaf look goes on with it, and a look that cannot say counts for nothing (the Mac's noteDeafScreen: no look while a dialog, a
   * prompt or the scrolled-back hold is up, no `no_input_box` while a turn runs, none while the owner types). A flag a dialog took is
   * raised again once it is empty.
   */
  async tick(w: WorkerRuntime, typing: () => Promise<boolean>): Promise<void> {
    const { id, notes: r } = w
    const run = r.deaf
    if ((run.sinceWall !== null || r.deafBackSince !== null) && w.host) {
      const look = await this.look(w, typing)
      if (look !== 'none') this.steps(id, r, run.observe(look === 'deaf', this.d.now(), this.d.wallS()))
      if (look === 'clear' && run.sinceWall === null && r.deafBackSince !== null) this.tellBack(id, r, r.deafBackSince)
    }
    if (run.needsYou && r.needsYou === null) this.raise(id, r)
    this.upkeep(id, r)
  }

  /** What this tick's one read of the pane is worth. */
  private async look(w: WorkerRuntime, typing: () => Promise<boolean>): Promise<DeafLook> {
    const r = w.notes
    // a real dialog or prompt is up (it has its own card and line), or the owner scrolled back: no evidence either way
    if (r.needsYou !== null && r.needsYou !== NEEDS_YOU_UNTYPEABLE) return 'none'
    if (r.promptWatch.current !== null || w.heldFor === 'copy_mode') return 'none'
    const escaped = (await w.host?.visibleRowsEscaped()) ?? null
    if (escaped !== null) {
      const rows = escaped.map(stripEscapes)
      if (liveDialog(rows).kind !== 'none' || detectPrompt(rows) !== null) return 'none'
    }
    const { look, why } = deafRead(escaped)
    if (look !== 'deaf') return look
    if (w.entry.state === 'busy' && why === 'no_input_box') return 'none' // a turn can hide the box
    return (await typing()) ? 'none' : 'deaf' // the owner's own typing in an attached window is the owner's
  }

  /** Typing works again, and the pane reads fine now: what Main handled since the run began (a little before its first refusal). */
  private tellBack(id: string, r: NoticeRuntime, since: number): void {
    if (r.deafBackLine === null) {
      const h = mainHandledSince(this.d.home, id, (since - 120) * 1000)
      forgetNoticeRecord(this.d.home, id, DEAF_BACK_KIND) // an earlier run's back line must not hold this one back
      resetSlot(r.deafBack)
      r.deafBackLine = lines.deafBack(this.d.threadName(id), id, h)
    }
    this.send(id, r.deafBack, DEAF_BACK_KIND, r.deafBackLine)
    if (r.deafBack.sent) {
      r.deafBackSince = null
      r.deafBackLine = null
    }
  }

  /** The pane is gone: the run ends here, and its recovery is said when the next pane is up and reads fine. */
  release(id: string, r: NoticeRuntime): void {
    this.steps(id, r, r.deaf.end())
  }

  /**
   * The alert for the owner, once per run, when it reaches Needs you: on the thread he reads (the default one), not in the stuck thread
   * alone, whose quiet line went unseen for hours. A clear failure gives it back, to be tried again after DEAF_ALERT_RETRY_S, at most
   * ALERT_TRIES posts in all (the Mac's sendDeafAlert). A config.json that cannot be read still alerts, on the inbox (phoneThread's
   * fallback, as the Mac's "general").
   */
  private alert(id: string, r: NoticeRuntime): void {
    const target = this.d.defaultThread?.() ?? NOTICE_FALLBACK_THREAD
    if (r.deafAlerted || r.deafAlertFailures >= ALERT_TRIES || this.d.now() < r.deafAlertRetryAt) return
    r.deafAlerted = true
    const since = r.deaf.sinceWall
    const text = lines.deafAlert(this.d.threadName(id), id, since === null ? 0 : Math.max(0, this.d.wallS() - since))
    this.d.audit('deaf_thread', { thread: id, step: 'alert' })
    this.track(
      this.d
        .post(target, text)
        .catch((): 'failed' => 'failed')
        .then((outcome) => {
          this.d.audit('deaf_alert', { thread: id, to: target, outcome })
          if (outcome !== 'failed') return
          r.deafAlerted = false
          r.deafAlertFailures++
          r.deafAlertRetryAt = this.d.now() + DEAF_ALERT_RETRY_S
          if (r.deafAlertFailures >= ALERT_TRIES)
            this.d.audit('deaf_alert', { thread: id, step: 'gave_up', tries: String(ALERT_TRIES) })
        }),
    )
  }

  private raise(id: string, r: NoticeRuntime): void {
    r.needsYou = NEEDS_YOU_UNTYPEABLE
    r.needsYouAt = new Date((r.deaf.sinceWall ?? this.d.wallS()) * 1000).toISOString()
    r.needsYouResetsAt = null
    this.d.audit('deaf_thread', { thread: id, step: 'needs_you' })
  }

  private suppressed(id: string): boolean {
    return noticeSuppressed(readNotices(this.d.home, id), NEEDS_YOU_UNTYPEABLE, this.d.wallS())
  }

  /** The notice goes out once, unless the debounce held it back; a run held back is told once the window has passed. */
  private upkeep(id: string, r: NoticeRuntime): void {
    if (r.deaf.needsYou) this.alert(id, r)
    if (!r.deaf.noticed) return
    if (r.deafSilent && !this.suppressed(id)) r.deafSilent = false
    if (r.deafSilent) return
    r.deafLine ??= lines.deaf(this.d.threadName(id), id)
    this.send(id, r.deafNotice, NEEDS_YOU_UNTYPEABLE, r.deafLine)
  }

  /** What became due on the watch: told, flagged or recovered. */
  steps(id: string, r: NoticeRuntime, steps: DeafStep[]): void {
    for (const st of steps) {
      if (st.kind === 'notice') {
        this.d.audit('deaf_thread', { thread: id, step: 'notice' })
        r.deafSilent = this.suppressed(id)
        resetSlot(r.deafNotice)
        r.deafLine = null
      } else if (st.kind === 'needsYou') {
        // a dialog's flag stays (the step is still audited); ours follows when it clears (`tick`)
        if (r.needsYou === null) this.raise(id, r)
        else this.d.audit('deaf_thread', { thread: id, step: 'needs_you' })
      } else {
        this.d.audit('deaf_thread', { thread: id, step: 'recovered' })
        if (r.needsYou === NEEDS_YOU_UNTYPEABLE) {
          r.needsYou = null
          r.needsYouAt = null
          r.needsYouResetsAt = null
        }
        r.deafLine = null
        r.deafAlerted = false
        r.deafAlertFailures = 0
        r.deafAlertRetryAt = 0
        resetSlot(r.deafNotice)
        const m = readNotices(this.d.home, id)
        const rec = m[NEEDS_YOU_UNTYPEABLE]
        if (rec?.open) writeNotices(this.d.home, id, { ...m, [NEEDS_YOU_UNTYPEABLE]: { ...rec, open: false } })
        if (r.deafSilent)
          r.deafSilent = false // a run whose notice was held back says nothing about clearing either
        else r.deafBackSince = st.sinceWall
      }
    }
    this.upkeep(id, r)
  }
}
