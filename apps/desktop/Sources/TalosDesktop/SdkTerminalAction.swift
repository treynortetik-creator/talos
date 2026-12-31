import AppKit
import TalosDesktopCore
import TalosSupervisor

/// "Open terminal" on an SDK thread in the Advanced menu: the bridge's terminal-on-demand flip, done from the Mac (`SdkTerminalFlip`), then the
/// pane is asked for the way Resume asks, and the Terminals window comes forward. The flip happens at idle (the bridge ends its session after
/// the turn that runs); the window lists the thread once its pane is up.
@MainActor
enum SdkTerminalAction {
  static func open(_ thread: String, model: SupervisorController) {
    guard model.workers?.options.sdkOnly != true else {
      model.notice = "Talos can’t open a terminal for this thread on your Mac."
      return
    }
    let home = model.workersHome
    let on = SdkDefault.read(atPath: SupervisorController.configPath)
    switch SdkTerminalFlip.open(talosHome: home, thread: thread, nowMs: Date().timeIntervalSince1970 * 1000, sdkDefault: on) {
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
