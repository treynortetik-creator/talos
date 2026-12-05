import Foundation
import TalosDesktopCore

/// Option C: a worker the owner has something open on is never the cap's victim. Quiet is not idle when the quiet worker is sitting on
/// a dialog or prompt, owes a pointer, or holds text the owner typed into its input box: stopping it would lose the question, the
/// message or the draft. The cap then picks another quiet worker, or holds the start (`WorkerPolicy.planStart`), the same as when every
/// slot is busy.
extension WorkerManager {
  /// True when this worker is waiting on the owner, or when that cannot be told (a read that fails is never "nothing open").
  func waitsOnOwner(_ id: String, now t: Double) -> Bool {
    guard let r = rt[id] else { return true }
    if r.needsYouPrompt != nil || r.pendingPointer || r.draftSince != nil || r.owed.leftover { return true }
    // the screen as it is now: a dialog just drawn has not been flagged yet, and a draft with no pointer waiting is never tracked
    let screen: String
    if tickReads.active, let seen = tickReads.screens[id] {
      screen = seen  // `advance` read it in this tick (a quiet pane's up to `screenRecheck` seconds ago), and nothing has been sent since
    } else {
      let capture = run(tmux(id).capturePane())
      guard capture.ok else { return true }
      screen = capture.out
    }
    let rows = TmuxCommands.parseCapture(screen)
    if guardShape(rows) != .none || holdsOwnerDraft(id, rows) { return true }
    // an attached client typed a moment ago: the owner is at the pane
    guard let activity = clientActivities(id) else { return true }
    return activity.contains { t - $0 < options.clientQuiet }
  }

  /// Text the owner typed into the input box and has not sent: a park (the cap's, or the idle limit's) would lose it. Talos's own pointer
  /// line is not the owner's draft, and a placeholder is not text (`draftPresent` reads the colours).
  func holdsOwnerDraft(_ id: String, _ rows: [String]) -> Bool {
    let ours = PointerTyper.boxText(rows: rows) == PointerTyper.text
    return !ours && draftPresent(id, rows)
  }
}
