import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Needs-you prompts: the sign-in window a login card's button, and the menu item, open, and a thread's Terminals tab for the rest.
extension SupervisorController {
  /// "Sign in to Claude again": the in-app window (link, Copy link, the code box). When Claude says it is signed in, a Main that was waiting
  /// on the sign-in starts again, cleanly (a cold start: `restartAfterSignIn`); thread sessions pick up the new credentials on their next request.
  /// `startNow`: the owner's own click asked (the popup's button, the menu item), so the login starts when the tools are found. From a needs-you
  /// event the window is only shown, behind nothing and without taking the keyboard; the owner presses the button himself.
  func showSignIn(startNow: Bool) {
    SignInCardController.shared.show(config: supervisor.currentConfig(), startNow: startNow, needed: claudeSignInSeenGone) { [weak self] in
      self?.supervisor.restartAfterSignIn()
      self?.startSdkMainAfterSignIn()
    }
  }

  /// `restartAfterSignIn` is the pane's. An SDK Main that stopped at the login question is started by the background helper, never as
  /// the owner: his own Stop stands.
  private func startSdkMainAfterSignIn() {
    guard mainOnSdkNow else { return }
    let files = FileManager.default
    if SdkMainStop.startsAfterSignIn(
      status: files.contents(atPath: workersHome + "/" + SdkMainStop.statusFile),
      stopMarker: files.contents(atPath: workersHome + "/" + SdkMainStop.stopMarkerFile))
    {
      startSdkMainThroughHelper()
    }
  }

  /// The agent was seen signed out of Claude, which `claude auth status` may deny: a pane at its sign-in (the app's own look, Main or a
  /// thread), or, with the agent on the SDK, what the background helper publishes.
  private var claudeSignInSeenGone: Bool {
    if case .dialog(let label)? = status.needsYou, Supervisor.isSignIn(label: label) { return true }
    if threadFacts(self).waiting.values.contains(WorkerNotice.signInKind) { return true }
    guard mainOnSdk || mainOnSdkNow else { return false }
    return SdkMainStop.signInNeeded(FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.statusFile))
  }

  func showThreadTerminal(_ thread: String) {
    TerminalWindowController.shared.attach(model: self)
    TerminalWindowController.shared.show(takeFocus: false, raise: true)
    TerminalWindowController.shared.select(thread, takeKeyboard: false)
  }
}
