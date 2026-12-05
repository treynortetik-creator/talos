import Foundation
import TalosDesktopCore

/// Option C: a worker's screen is read from tmux only when it can have changed. A pane that printed nothing since the last read shows the
/// same screen, and every launch of tmux costs CPU and an antivirus scan, so a quiet session costs no read of its screen at all, until the
/// safety read (`screenRecheck`). Everything that is decided from the screen (a dialog's settle time, the idle park, the busy window) still
/// runs every tick, on the screen last read: the clocks do not stop.
///
/// NEVER for a key. Every key a worker is sent passes `sendKey` (WorkerKeyGuard.swift), which reads the pane live, with its colours, right
/// before the key; nothing here is consulted there. And never while anything is open on the screen: a dialog, a prompt, an owed pointer, a
/// draft, a worker that is starting or stopping.
struct ScreenShot {
  /// The pane's `#{window_activity}` (whole seconds) when the screen was read, and the wall clock BEFORE the read began.
  var activity: Double?
  var wall: Double
  var awake: Double
  /// The screen then showed no dialog and no prompt.
  var quiet: Bool
}

extension WorkerManager {
  /// The worker's screen (plain, as `capture-pane -p -J` prints it) for this tick: the last one when it cannot have changed, else a read.
  /// nil: the read failed, and no decision is made from a screen that was not read.
  /// A read is `captureWithActivity`: the screen and the pane's output time in one tmux call, so the time belongs to the screen beside it,
  /// and it replaces the pane state's own (`ps.activity`) for everything decided from the screen (busy, the idle clock). The screen kept
  /// for a quiet pane keeps its time with it (`shot.activity`, which the pane's time must still equal).
  func screenForTick(_ id: String, ps: inout TmuxCommands.PaneState) -> String? {
    if let kept = unchangedScreen(id, ps: ps) { return kept }
    let wall = now()
    let look = run(tmux(id).captureWithActivity())
    guard look.ok, let capture = TmuxCommands.parseCaptureWithActivity(look.out) else {
      rt[id]?.shot = nil  // a read that failed leaves nothing to take for the screen
      return nil
    }
    ps.activity = capture.activity
    let rows = TmuxCommands.parseCapture(capture.text)
    let quiet = guardShape(rows) == .none && !DialogMatcher.liveScreen(rows).isDialog
    rt[id]?.shot = ScreenShot(activity: capture.activity, wall: wall, awake: awake(), quiet: quiet)
    return capture.text
  }

  /// The screen last read, when nothing has been printed since. tmux's activity time is whole seconds: a pane that printed later in the same
  /// second as the read has the same time. So it counts only when the read began after that second had ended (any later output then has a
  /// later time), the pane's time is the one it had then, and the safety read is not yet due.
  private func unchangedScreen(_ id: String, ps: TmuxCommands.PaneState) -> String? {
    guard let r = rt[id], r.entry.state == "live" || r.entry.state == "busy", let shot = r.shot, shot.quiet, let text = r.screenText,
      let activity = ps.activity, activity == shot.activity, shot.wall.rounded(.down) > activity,
      awake() - shot.awake < options.screenRecheck, awake() >= shot.awake
    else { return nil }
    // open on the screen, or owed to it: always read
    if r.pendingPointer || r.needsYouPrompt != nil || r.draftSince != nil || r.owed.leftover || r.enterOwed || r.promptWatch.current != nil
      || r.heldPrompt != nil || r.entry.dialog != nil || r.offer.paneSeen != nil
    { return nil }
    return text
  }
}
