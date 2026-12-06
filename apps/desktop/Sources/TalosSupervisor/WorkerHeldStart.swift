import Foundation
import TalosDesktopCore

/// A start that waits for a free slot (`hold`, WorkerBusy.swift) and what happens to it when the wait ends. Split out of `WorkerManager`
/// to keep that file under the size limit.
extension WorkerManager {
  /// What a held start waits for. The slot wait ends quietly (the hub hands a message to Main); a read that failed for the whole wait fails
  /// the start with its own plain reason, so the owner sees why nothing started.
  enum HeldWhy { case slots, tmuxUnreadable, loginUnreadable, sdk }

  /// Why a start is held, and since when. The login-shell wait runs on the awake clock (a Mac that sleeps through it has not waited);
  /// the slot and tmux waits on the wall clock as they always have.
  struct HeldReason {
    var why: HeldWhy
    var wall: Double
    var awake: Double
    static let slots = HeldReason(why: .slots, wall: 0, awake: 0)
  }

  /// The one line for a start that waited for the login shell and was dropped: the thread stays parked, and the next message tries again.
  static let loginDroppedLine = "The login shell could not be read, so the session was not started; it will try again with the next message."
  static let loginDroppedKind = "start held: login shell"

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

  /// How long this reason has held the start: the login-shell wait on the awake clock, the others on the wall clock, each from its own start.
  func heldWaited(_ reason: HeldReason, now t: Double) -> Double {
    reason.why == .loginUnreadable ? awake() - reason.awake : t - reason.wall
  }

  func retryHeld(settings: DedicatedSettings, now t: Double) {
    for id in Array(rt.keys) {
      guard let r = rt[id], r.heldSince != nil else { continue }
      guard let s = settings.threads[id] else {
        rt[id]?.heldSince = nil
        continue
      }
      let reason = r.heldWhy
      let waited = heldWaited(reason, now: t)
      // a start held for the SDK runner waits for it to let go of the thread (a turn there runs to its end): its own, longer limit
      if reason.why == .sdk, waited <= Self.sdkHold, sdkHolds(id) { continue }
      if waited > (reason.why == .sdk ? Self.sdkHold : options.capHold) {
        audit("worker_start_hold_dropped thread=\(id) after_s=\(Int(waited)) unreadable=\(reason.why != .slots) why=\(reason.why)")
        if let why = Self.heldFailure(reason.why, seconds: Int(waited)) {
          // tmux could not be read for the whole wait: the session was not started, and that is said where the owner sees every other
          // start that failed (an update restart then counts it as failed, not as quietly not restarted)
          rt[id]?.heldWhy = .slots
          rt[id]?.controlHold.action = nil
          fail(id, "start_failed", why)
          continue
        }
        if reason.why == .loginUnreadable {
          // the login shell could not be read for the whole wait. Not a failure of the thread: it stays parked and the next message
          // starts it once the shell reads. The owner is told, once, where a dropped control is told.
          rt[id]?.controlHold.action = nil
          rt[id]?.controlHold.note.reset()
          rt[id]?.controlHold.droppedLine = Self.loginDroppedLine
          rt[id]?.controlHold.droppedKind = Self.loginDroppedKind
        } else {
          noteControlDropped(id)  // every slot stayed busy: the hub's deadline hands a message to main (worker_cap)
        }
        rt[id]?.heldSince = nil
        rt[id]?.heldWhy = .slots
        rt[id]?.pendingPointer = false
        continue
      }
      if case .hold = WorkerPolicy.planStart(live: liveList(now: t, except: id, maxLive: settings.maxLive), maxLive: settings.maxLive) { continue }
      // a start held for the SDK runner resumes what the runner handed back, which was not there when it was asked for
      requestStart(id, s, resume: r.heldResume || (reason.why == .sdk && r.entry.session_id != nil), settings, t)
    }
  }

  /// The reason a hold that ran out fails the start; nil for the slot wait and the login-shell wait (those are dropped).
  static func heldFailure(_ why: HeldWhy, seconds: Int) -> String? {
    switch why {
    case .slots: return nil
    case .tmuxUnreadable: return "tmux could not be read for \(seconds) s, so the session was not started"
    case .loginUnreadable: return nil  // dropped and said, not failed (`loginDroppedLine`)
    case .sdk: return nil  // the runner never let go: dropped, the thread stays as it is
    }
  }
}
