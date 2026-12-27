import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// The menu under the Talos head. Its own view so a test can draw it and a person can read the words: one status line, at most one
/// fix button, then the few things most people want. Everything else is in the Mac window (`MacWords.macWindow`). No submenus.
/// Plain words only (`MacWordsGuardTests`).
struct StatusMenuContent: View {
  @ObservedObject var model: SupervisorController
  @ObservedObject var web: WebController
  @ObservedObject var status: StatusCoordinator
  @ObservedObject var updates: UpdateController
  @ObservedObject var allowUpdates: CloneConfirmCenter
  @ObservedObject var helper = SuperviseAgentHost.shared
  @ObservedObject private var movedAway = MovedAwayController.shared
  /// A test seam: the facts and the update dot, for a picture of a state this Mac is not in.
  var factsForTest: StatusMenuModel.Facts?
  var updateReadyForTest: Bool?
  @Environment(\.openWindow) private var openWindow

  private var facts: StatusMenuModel.Facts { factsForTest ?? model.menuFacts(web: web, status: status, helper: helper) }

  var body: some View {
    let facts = facts
    let line = StatusMenuModel.status(facts)
    Text(line.line)
    if let fix = line.fix {
      Button(StatusMenuModel.title(fix)) { perform(fix) }
    }
    Divider()
    Button(MacWords.openTalos) { if !SetupForward.takes(model: model, via: { openWindow(id: $0) }) { web.show() } }
      .onAppear { web.refreshDevicePinned(useCachedId: true) }
      .keyboardShortcut("t")
    if facts.moved == nil {
      Button(MacWords.sendQuickMessage) { QuickCompose.shared.show(anchor: QuickCompose.shared.anchorProvider?()) }
        .keyboardShortcut("n")
    }
    if StatusMenuModel.showsRestart(configured: model.configured && facts.moved == nil, fix: line.fix) {
      Button(MacWords.restartMyAgent) { model.restartFromPress(site: .statusMenu) }.disabled(
        helper.quitStopping || helper.stopping || model.agentPlace.moveWaits || !RestartAgentMenu.enabled(
          configured: model.configured, onSdk: model.mainOnSdk, sdkMainRunning: model.sdkMainRunningNow,
          helperStopped: model.sdkHelperStoppedNow, sessionIsUp: model.sessionIsUp, holdsSessionLock: model.supervisor.holdsSessionLock))
    }
    Divider()
    // never twice: not here while it is the fix button under the status line
    if facts.moved == nil, StatusMenuModel.showsSignIn(onSdk: model.mainOnSdk, signedOut: facts.signedOut, fix: line.fix) {
      Button(MacWords.signInToClaude) { model.showSignIn(startNow: true) }
    }
    if facts.moved == nil, StatusMenuModel.showsConnect(setupNeeded: facts.setupNeeded, notConnected: facts.notConnected, fix: line.fix) {
      Button(MacWords.connectThisMac) { SignInAction.start(model: model) }
    }
    if updateReadyForTest ?? updates.menuDot {
      Button(MacWords.installUpdate) { updates.menuChoice() }
    }
    if allowUpdates.pending != nil {
      Button("Allow updates\u{2026}") { allowUpdates.showAgain() }
    }
    Button(MacWords.settings) { SettingsRouter.openSettings(web: web) { openWindow(id: $0) } }
      .keyboardShortcut(",")
    Button(MacWords.macWindowItem) { SettingsRouter.openMacWindow { openWindow(id: $0) } }
    Divider()  // Quit stands apart, so nobody hits it on the way to Settings
    // one item, worded by what runs: a host that keeps the agent, or one that stops it with the app
    let keeps = model.hostKind == .tmux || model.mainOnSdk || facts.moved != nil
    Button(StatusMenuModel.quitTitle(keepsAgent: keeps)) {
      if keeps { model.quitFromMenu() } else { model.stopThenQuit() }
    }
    .keyboardShortcut("q")
  }

  private func perform(_ fix: StatusMenuModel.Fix) {
    switch fix {
    case .setUp:
      model.setAsideIfStale()  // a file that is no longer good opens the setup screens (#1362)
      openWindow(id: "onboarding")
      NSApp.activate(ignoringOtherApps: true)
    case .seeBlocked: SettingsRouter.open(.setup) { openWindow(id: $0) }  // its blocked panel lists every process
    case .seeAgent: SettingsRouter.open(.agent) { openWindow(id: $0) }
    case .showScreen:
      TerminalWindowController.shared.attach(model: model)
      TerminalWindowController.shared.show()
      TerminalWindowController.shared.select(SessionSwitcher.mainId, takeKeyboard: true)  // the question is the agent's, whatever thread was open there
    case .startAgent where model.startBlock != nil: SettingsRouter.open(.agent) { openWindow(id: $0) }  // the reason stands there, beside Start
    case .startAgent:
      // Only a plain Start, as the button says: the card can have changed since the menu was drawn (to "Reset and start", which
      // ends things), and then nothing happens here. On the SDK it is the background helper's own Start.
      if model.notRunningCard?.action == .start { model.startFromPress(asOwner: true) } else if model.sdkStartOffered { model.startSdkMainFromMenu() }
    case .signIn: model.showSignIn(startNow: true)
    case .connectMac: SignInAction.start(model: model)
    case .tryAgain:
      web.retryNow()
      status.pollRelay()
    case .seeMoved: web.show()
    case .showWaiting:
      web.show()
      web.sendWhenReady(.navigate(path: StatusMenuModel.waitingPath), reveal: false)
    }
  }
}
