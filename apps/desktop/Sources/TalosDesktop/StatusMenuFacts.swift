import Foundation
import TalosDesktopCore
import TalosSupervisor

/// What the app knows right now, as the menu's status line reads it (`StatusMenuModel.status`). Lock reads and small files only.
extension SupervisorController {
  func menuFacts(web: WebController, status coordinator: StatusCoordinator, helper: SuperviseAgentHost) -> StatusMenuModel.Facts {
    var f = StatusMenuModel.Facts()
    f.moved = MovedAwayController.shared.moved?.title
    f.quitStopping = helper.quitStopping || helper.stopping
    f.setupNeeded = OnboardingMarker.isNeeded(configured: configured, pending: OnboardingMarker.isPending(home: NSHomeDirectory()))
    f.configUnreadable = status.configUnreadable
    if case .blocked = status.phase { f.blocked = true }

    // The Claude sign-in: only what was really seen. A pane: the app's own look at Claude's sign-in screen or its "Not logged in"
    // line. A thread: its own pane waiting on the same. The SDK: what the background helper publishes (below).
    if threadFacts(self).waiting.values.contains(WorkerNotice.signInKind) { f.signedOut = true }

    f.agent = menuAgent(helper: helper, coordinator: coordinator, signedOut: &f.signedOut)

    f.add(needsYou: status.needsYou, popup: status.askHasPopup)
    if status.safetyDialog != nil { f.needsYouHere = true }

    if web.hasRelay {
      f.notConnected = ConnectOffer.show(page: web.pageState, devicePinned: web.devicePinned)
      f.serverUnreachable = f.serverUnreachable || web.pageState == .unreachable || coordinator.relayChecks.unreachable
      f.phoneCut = coordinator.bridge.map { $0 != .healthy } ?? false
      f.thisMacOnly = web.onOwnServer
      f.checking = coordinator.bridge == nil || coordinator.relayOK == nil
    }

    var helperNeedsLook = false
    if configured {
      let running: Bool = { if case .running = helper.state { return true } else { return false } }()
      helperNeedsLook =
        SuperviseAgent.menuOffersReplace(helper.state, problem: helper.lastProblem)
        || (!running && SuperviseAgent.problemLine(helper.lastProblem) != nil)
    }
    f.needsALook = f.needsALook || SupervisorNotice.needsALook(liveNotice) || helperNeedsLook || !threadNotice.isEmpty
    f.badge = web.needsYou
    f.agentName = coordinator.agentName
    return f
  }

  private func menuAgent(helper: SuperviseAgentHost, coordinator: StatusCoordinator, signedOut: inout Bool) -> StatusMenuModel.Agent {
    // Just opened: the app takes seconds to settle on the SDK, longest after a Mac restart, and reads as a pane not started until
    // then. The settings already say who runs the agent, so its helper is asked at once.
    // And a Stop pressed during a move to a window counts here at once, while the agent without one may still be ending, or not have heard it.
    let settling = (notRunningState == .notStarted && mainOnSdkNow) || (notRunningState == .stoppedByOwner && sdkMainRunningNow)
    switch settling ? nil : notRunningState {
    case .notStarted, .stoppedByOwner: return .off
    case .waitingToStart, .checking, .resetting: return .waitingToStart
    case .waitingToStop: return .stopping
    case .failed: return .stopped
    case .tmuxUnanswered: return .notAnswering
    case .blocked: return .up  // `blocked` says it
    case nil: break
    }
    guard configured else { return .up }
    if mainOnSdk || settling {
      // no pane: the background helper runs Main, and says how it stands in its status file
      let sdk = StatusMenuModel.sdkAgent(
        status: FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.statusFile), running: sdkMainRunningNow,
        stuck: coordinator.helperStuck, helperProblem: !helper.lastProblem.isEmpty,
        downFor: coordinator.sdkDownFor(running: sdkMainRunningNow))
      if sdk.signedOut { signedOut = true }
      return sdk.agent
    }
    if status.phase == .stopping { return .stopping }
    if status.agentUnreachable { return .notAnswering }
    switch status.needsYou {
    case .stuck, .notReading, .stalled: return .notAnswering
    default: break
    }
    switch status.phase {
    case .starting, .cleaningUp, .waitingToRestart: return .starting
    default: return .up
    }
  }
}
