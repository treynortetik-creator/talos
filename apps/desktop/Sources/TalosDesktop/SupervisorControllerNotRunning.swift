import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The menu's one reason line and one button for every state where the agent is not running, or cannot start or stop (`NotRunningCard`).
extension SupervisorController {
  var notRunningState: NotRunningCard.State? {
    guard configured, !status.configUnreadable, !mainOnSdk else { return nil }
    switch status.tmuxWait {
    case .resetting: return .resetting
    case .stopping: return .waitingToStop
    case .starting(let can): return .waitingToStart(canStartAnyway: can)
    case .checking: return .checking
    case .none: break
    }
    switch status.phase {
    case .idle: return .notStarted
    case .blocked(let b): return .blocked(safeToStartAnyway: BlockedText.offersStartAnyway(b))
    case .stopped(.user): return .stoppedByOwner
    case .stopped(.tmuxUnanswered): return .tmuxUnanswered(sentence: TmuxUnansweredText.unanswered, endsThreads: workersRunning)
    case .stopped(.tmuxResetFailed): return .tmuxUnanswered(sentence: TmuxUnansweredText.resetFailed, endsThreads: workersRunning)
    case .stopped(let r): return .failed(sentence: r.plainSentence, retryCannotWork: r.retryCannotWork)
    default: return nil
    }
  }

  /// The person's own Stop keeps the agent off, wherever it would run: what "My agent now" says too.
  var stoppedByPerson: Bool {
    let place = agentPlace
    guard !place.isUp else { return false }
    return notRunningState == .stoppedByOwner
      || place.onSdk && SdkMainStop.ownerStopMarker(FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.stopMarkerFile))
  }

  /// Main runs on the SDK through the bridge: there is no pane to start, stop or restart, and nothing is "not running".
  var mainOnSdk: Bool { status.mainRuntime == .sdk && status.phase == .idle }

  var notRunningCard: NotRunningCard? { notRunningState.map(NotRunningCard.make) }

  func perform(_ action: NotRunningCard.Action) {
    switch action {
    case .start, .tryAgain: start()
    case .startNewConversation: startNewConversation()
    case .startAnyway: startAnyway()
    case .resetAndStart: resetAndStart()
    }
  }

  /// "Reset and start": ends Talos's own background window (this user's, this socket only), then starts the agent.
  func resetAndStart() {
    guard prepareToStart() else { return }
    supervisor.startTicking(); supervisor.resetAndStart()
  }
}
