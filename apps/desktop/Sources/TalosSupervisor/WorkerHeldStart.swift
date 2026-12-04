import Foundation
import TalosDesktopCore

/// A start that waits for a free slot (`hold`, WorkerBusy.swift) and what happens to it when the wait ends. Split out of `WorkerManager`
/// to keep that file under the size limit.
extension WorkerManager {
  /// What an owner's control (Restart, Start fresh, Resume) that is held for a slot leaves behind: the action while it waits, and, once
  /// the hold has run out without a start, the one line that says so (kept, with its notice, until it is sent).
  struct ControlHold {
    var action: String?
    var droppedLine: String?
    var droppedKind: String?
    var note = NoticeState()
  }

  /// After a control's `requestStart`: when that start is being held for a slot, it is the owner's control that waits (the newest one
  /// wins, as for the bridge's line of record).
  func noteHeldControl(_ id: String, _ action: String) {
    if rt[id]?.heldSince != nil { rt[id]?.controlHold.action = action }
  }

  /// The hold ran out: the owner was told "Restarting this thread's session…" when the bridge took the request, so the thread now says it
  /// did not run. A message's own held start is the hub's to hand to Main (`worker_cap`) and says nothing here.
  func noteControlDropped(_ id: String) {
    guard let action = rt[id]?.controlHold.action else { return }
    rt[id]?.controlHold.action = nil
    guard let line = WorkerNotice.controlDroppedLine(action: action) else { return }
    rt[id]?.controlHold.note.reset()
    rt[id]?.controlHold.droppedLine = line
    rt[id]?.controlHold.droppedKind = WorkerNotice.controlDroppedKind(action: action)
  }

  /// The line for a dropped control: sent, and tried again each tick while a clear failure leaves it unsent (like the cut-turn line).
  func tellControlDropped(_ id: String) {
    guard let line = rt[id]?.controlHold.droppedLine, let kind = rt[id]?.controlHold.droppedKind else { return }
    sendNotice(id, \.controlHold.note, kind: kind, text: line)
    if rt[id]?.controlHold.note.sent == true { rt[id]?.controlHold.droppedLine = nil }
  }

  func retryHeld(settings: DedicatedSettings, now t: Double) {
    for id in Array(rt.keys) {
      guard let r = rt[id], let since = r.heldSince else { continue }
      guard let s = settings.threads[id] else {
        rt[id]?.heldSince = nil
        continue
      }
      if t - since > options.capHold {
        audit("worker_start_hold_dropped thread=\(id) after_s=\(Int(t - since)) unreadable=\(r.heldUnreadable)")
        if r.heldUnreadable {
          // tmux could not be read for the whole wait: the session was not started, and that is said where the owner sees every other
          // start that failed (an update restart then counts it as failed, not as quietly not restarted)
          rt[id]?.heldUnreadable = false
          rt[id]?.controlHold.action = nil
          fail(id, "start_failed", "tmux could not be read for \(Int(t - since)) s, so the session was not started")
          continue
        }
        // every slot stayed busy: drop it; the hub's deadline hands a message to main (worker_cap), and an owner's control says it did not run
        noteControlDropped(id)
        rt[id]?.heldSince = nil
        rt[id]?.pendingPointer = false
        continue
      }
      if case .hold = WorkerPolicy.planStart(live: liveList(now: t, except: id, maxLive: settings.maxLive), maxLive: settings.maxLive) { continue }
      requestStart(id, s, resume: r.heldResume, settings, t)
    }
  }
}
