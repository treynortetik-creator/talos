import Foundation
import TalosDesktopCore

extension WorkerManager {
  /// Keeps a start for the next tick. `heldSince` stays put, so the hold still ends. The reason has its own start: a hold that changes
  /// reason (a slot wait that becomes a login-shell wait, or the other way) counts the new reason's wait from the change.
  func hold(_ id: String, resume: Bool, now t: Double, why: HeldWhy = .slots) {
    if why == .slots && (rt[id]?.heldSince == nil || rt[id]?.heldWhy.why != why) { rt[id]?.slotNote.reset() }
    if rt[id]?.heldSince == nil {
      rt[id]?.heldSince = t
      rt[id]?.controlHold.action = nil  // a new hold: what an earlier one left is not this one's (`noteHeldControl` marks a control's)
      rt[id]?.heldWhy = HeldReason(why: why, wall: t, awake: awake())
    } else if rt[id]?.heldWhy.why != why {
      rt[id]?.heldWhy = HeldReason(why: why, wall: t, awake: awake())
    }
    rt[id]?.heldResume = resume
    tellSlotWait(id)
  }

  func tellSlotWait(_ id: String) {
    guard let r = rt[id], r.heldSince != nil, r.heldWhy.why == .slots, r.pendingPointer, !r.slotNote.sent, !r.slotNote.inFlight else { return }
    let running = rt.first { $0.value.entry.state == "busy" } ?? rt.first { $0.value.entry.state == "live" }
    // A system line in another thread can only identify it by id (WorkerNotice).
    let name = running.map { WorkerNotice.quoted([$0.key]) } ?? ""
    let who = name.isEmpty ? "another thread" : name
    sendNotice(id, \.slotNote, kind: "waiting for room", text: "This thread is waiting for room while \(who) is running.")
  }

  /// A start over the limit that really happened (the entry is `starting`; one held or refused is not, and is asked again by
  /// `retryHeld`): logged, and its thread's line kept until it is sent.
  func noteOverLimitStart(_ id: String) {
    guard rt[id]?.entry.state == "starting" else { return }
    audit("worker_start_over_limit thread=\(id)")
    rt[id]?.busyNote.reset()
    rt[id]?.busyLine = BackgroundWork.busyLine
    tellComputerBusy(id)
  }

  /// The "computer is busy" line: sent, and tried again each tick while a clear failure leaves it unsent (like the background-cut
  /// line). One per start, and never more than one in the notice window (`noticeDebounce`, ten minutes), so a thread woken again and
  /// again says it once.
  func tellComputerBusy(_ id: String) {
    guard let line = rt[id]?.busyLine else { return }
    sendNotice(id, \.busyNote, kind: BackgroundWork.busyKind, text: line)
    if rt[id]?.busyNote.sent == true { rt[id]?.busyLine = nil }
  }
}
