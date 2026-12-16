import Foundation
import TalosDesktopCore

/// Where the app owns a thread's pane, the switch of a thread's `runtime` is the bridge's hand-over (`worker-lifecycle/switch.ts`) played from the
/// app's side. One owner at a time, in order, never a message to Main:
///
/// To `sdk`: the thread is no longer a pane thread (`DedicatedSettings.sdkThreads`), so a live pane is parked after its turn (the
/// ordinary "switched off" park: at idle, never mid-turn; the owner's own limit still ends a hung one). Once the pane has ended, the session id
/// and a message still owed go to `workers/<id>/session-handoff`, and only then does the thread leave workers.json. The runner takes the
/// file and resumes the id. It starts only after the entry is gone (the bridge holds a start while workers.json lists the thread).
///
/// Back to `cli`: the runner ends its session, writes `session-handoff` and deletes its entry in `sdk-workers.json`. When the runner no longer lists
/// the thread and no pane of ours holds it, the id becomes the thread's own and a message left owed is owed on the pane (a cold start, once).
/// A start asked for while the runner still lists the thread is held (`.sdk`), for as long as the runner's own hold (30 minutes).
extension WorkerManager {
  /// The bridge's `SDK_HOLD_S`: how long a start waits for the runner to let go.
  static let sdkHold: Double = 30 * 60

  /// Does the runner still hold this thread? A registry that cannot be read does not say who owns it: it holds.
  func sdkHolds(_ id: String) -> Bool { SdkHandoff.owner(talosHome: options.talosHome, thread: id) != .free }

  /// A start for a thread the runner still lists waits (`.sdk`); true when it was held.
  func holdForSdk(_ id: String, resume: Bool, now t: Double) -> Bool {
    guard sdkHolds(id) else { return false }
    if rt[id]?.heldSince == nil { audit("worker_start_held thread=\(id) reason=sdk") }
    hold(id, resume: resume, now: t, why: .sdk)
    return true
  }

  /// A pane that has ended for a thread that is the runner's: its id and owed message are handed over, and the entry goes. Nothing is
  /// dropped on a guess: a pane still there, a look still to be made at an old session, or a write that failed leaves the entry for the next tick.
  func handOverToSdk(_ settings: DedicatedSettings, now t: Double) {
    for (id, r) in rt.sorted(by: { $0.key < $1.key }) where settings.sdkThreads[id] != nil {
      guard !r.adoptPending, WorkersFile.restingStates.contains(r.entry.state), r.pgid == 0, r.entry.pane_pid <= 0 else { continue }
      guard SdkHandoff.give(talosHome: options.talosHome, thread: id, sessionId: r.entry.session_id, owed: r.pendingPointer) else {
        audit("worker_handover_waits thread=\(id) why=file")
        continue
      }
      closeNoticeRecord(id)
      endRefusalRun(id)  // the run's closing line, before the thread's state goes
      rt[id] = nil
      absentSince[id] = nil
      dirty = true
      audit("worker_handed_to_sdk thread=\(id)\(r.pendingPointer ? " owed=yes" : "")")
    }
  }

  /// What the runner left for a pane thread, taken once it has let go of the thread and no pane of ours holds it.
  func takeFromSdk(_ settings: DedicatedSettings, now t: Double) {
    for (id, s) in settings.threads.sorted(by: { $0.key < $1.key }) {
      guard unreadableKept[id] == nil, let h = SdkHandoff.peek(talosHome: options.talosHome, thread: id) else { continue }
      guard SdkHandoff.owner(talosHome: options.talosHome, thread: id) == .free else { continue }
      if let r = rt[id], r.adoptPending || !WorkersFile.restingStates.contains(r.entry.state) || r.pgid > 0 { continue }
      if rt[id] == nil { rt[id] = Runtime(entry: .init(threadId: id, cwd: s.cwd ?? options.agentDir, model: s.model)) }
      if let sid = h.sessionId {
        let old = rt[id]?.entry.session_id
        let before = rt[id]?.entry.previous_ids ?? []
        if let old, old != sid { rt[id]?.entry.previous_ids = Array((before + [old]).suffix(5)) }
        rt[id]?.entry.session_id = sid
      }
      if h.owed {
        rt[id]?.owePointer(cold: true, now: t, wakeAt: nil)
        rt[id]?.owed.restored = true  // `reviveOwed` starts the pane for it (the deadline is checked again before the line is typed)
      }
      SdkHandoff.remove(talosHome: options.talosHome, thread: id)
      dirty = true
      audit("worker_taken_from_sdk thread=\(id)\(h.owed ? " owed=yes" : "")")
    }
  }
}
