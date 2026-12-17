import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Facts about Main that both the Terminals window and the Terminal screen in the main window list from.
@MainActor
enum SessionList {
  /// Main's facts as the switcher lists them. `hasScreen`: a tmux session for Main exists (live or with a dead pane).
  static func mainFacts(_ model: SupervisorController, hasScreen: Bool) -> SessionSwitcher.MainFacts {
    let onSdk = model.status.mainRuntime == .sdk
    let state = mainState(configured: model.configured, onSdk: onSdk, sdkMainUp: model.status.sdkMainUp, phase: model.status.phase)
    var waiting: String?
    switch model.status.needsYou {
    case .dialog(let what)?: waiting = what
    case let n?: waiting = SupervisorController.describe(n, popup: model.status.safetyDialog != nil)
    case nil: break
    }
    return .init(state: state, hasScreen: screen(onSdk: onSdk, hasScreen: hasScreen), needsYou: waiting, onSdk: onSdk)
  }

  /// Main's state. The SDK check comes after "not set up" and before the pane supervisor's phase, which stays idle on the SDK.
  static func mainState(configured: Bool, onSdk: Bool, sdkMainUp: Bool, phase: Supervisor.Phase) -> SessionSwitcher.MainState {
    if !configured { return .notSetUp }
    if onSdk && sdkMainUp { return .running }
    switch phase {
    case .idle: return .notStarted
    case .starting, .cleaningUp, .waitingToRestart: return .starting
    case .running: return .running
    case .stopping: return .stopping
    case .blocked: return .stopped(failure: SupervisorNotice.blocked)
    case .stopped(let r): return .stopped(failure: r.isFailure ? r.plainSentence : nil)
    }
  }

  /// There is no tmux pane for an SDK Main, whatever the probe found (a stale `agent` session is not Main).
  static func screen(onSdk: Bool, hasScreen: Bool) -> Bool { onSdk ? false : hasScreen }

  static func resumeOutcome(_ r: WorkerManager.ResumeRequest) -> TerminalSessions.ResumeOutcome {
    switch r {
    case .asked: return .asked
    case .alreadyPending: return .alreadyPending
    case .parkPending: return .parkPending
    case .failed: return .failed
    }
  }
}
