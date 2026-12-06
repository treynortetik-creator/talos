import AppKit
import TalosDesktopCore
import TalosSupervisor

/// "Open terminal" on an SDK thread in the Advanced menu: the bridge's terminal-on-demand flip, done from the Mac (`SdkTerminalFlip`), then the
/// pane is asked for the way Resume asks, and the Terminals window comes forward. The flip happens at idle (the bridge ends its session after
/// the turn that runs); the window lists the thread once its pane is up.
@MainActor
enum SdkTerminalAction {
  /// "Open terminal" for MAIN while it runs on the SDK. THE SEAM FOR #237: the flip to the pane at Main's idle is that ticket's policy (W8-3) and
  /// has no file contract yet, so nothing is written here. #237 replaces this body (write its record, ask for the pane, show the window).
  static func openMain(model: SupervisorController) {
    model.notice = MainRuntimeChoice.openTerminalNotYet
  }

  static func open(_ thread: String, model: SupervisorController) {
    let home = model.workersHome
    switch SdkTerminalFlip.open(talosHome: home, thread: thread, nowMs: Date().timeIntervalSince1970 * 1000) {
    case .flipped:
      _ = model.workers?.requestResume(thread)
      TerminalWindowController.shared.attach(model: model)
      TerminalWindowController.shared.show()
    case .notSdk:
      TerminalWindowController.shared.attach(model: model)  // not on the SDK (any more): the ordinary open
      TerminalWindowController.shared.show()
    case .failed(let why):
      model.notice = "Couldn't open the terminal: \(why)."
    }
  }
}
