import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// What the menu bar item's menu holds. Its own view (it was inline in the app's scene) so a test can draw it and a person can read
/// the words: the status lines first ("Agent: ...", "Talos server: ...", "Your Mac: ..."), then the everyday items, and every
/// engineer item inside the Advanced submenu (`AdvancedMenuItems`). Plain words only outside Advanced (`MacWordsGuardTests`).
struct StatusMenuContent: View {
  @ObservedObject var model: SupervisorController
  @ObservedObject var web: WebController
  @ObservedObject var status: StatusCoordinator
  @ObservedObject var companion: CompanionController
  @ObservedObject var updates: UpdateController
  @ObservedObject var allowUpdates: CloneConfirmCenter
  @ObservedObject var helper = SuperviseAgentHost.shared
  @Binding var companionOn: Bool
  @Environment(\.openWindow) private var openWindow

  /// What blocks a start, when that is the phase.
  private var blockedBy: [TakeoverCheck.Blocker]? {
    if case .blocked(let b) = model.status.phase { return b }
    return nil
  }

  var body: some View {
    if model.configured {
      ForEach(Array(status.summary.lines.enumerated()), id: \.offset) { _, l in Text(l) }
    } else {
      Text(MacWords.agentLine("not set up"))
    }
    if model.configured, let runtime = model.status.mainRuntime {
      Text(MainRuntimeChoice.menuLine(runtime, advanced: false))
      if let next = model.status.mainRuntimeChange { Text(MainRuntimeChoice.changeLine(to: next)) }
      if model.status.mainWaitsOnSdkHost { Text(MainRuntimeChoice.waitsOnSdkHostLine) }
    }
    let card = model.notRunningCard
    ForEach(Array(StatusMenuModel.noticeLines(card: card?.reason, liveNotice: model.liveNotice).enumerated()), id: \.offset) { _, l in Text(l) }
    if model.configured {
      ForEach(Array(SuperviseAgent.menuLines(helper.state, problem: helper.lastProblem).enumerated()), id: \.offset) { _, l in Text(l) }
      if SuperviseAgent.menuOffersReplace(helper.state, problem: helper.lastProblem) {
        Button(OnboardingCopy.replaceHelper) { Task { await model.retrySuperviseAgent() } }
      }
      // #1393: an install replaced an older helper; a notice only, until the owner dismisses it
      if !helper.notice.isEmpty {
        Text(helper.notice)
        Button(OnboardingCopy.dismissNotice) { helper.dismissNotice() }
      }
    }
    // a thread session's line, apart from Main's: it shows while that thread still waits or is still failed
    if !model.threadNotice.isEmpty { Text(model.threadNotice) }
    Divider()
    Button("Show Talos") {
      web.show()
    }
    .onAppear { web.refreshDevicePinned(useCachedId: true) }
    .keyboardShortcut("t")
    Button("Sign in to Claude again…") { model.showSignIn(startNow: true) }
    if web.hasRelay {
      switch web.pageState {
      case .signedIn: Button(MacWords.signOutWindow) { SignOutAction.run(web: web) }
      case .signedOut: EmptyView()
      case .unreachable:
        Text(PageState.unreachableLine)
        Button("Try now") { web.retryNow() }
      case .loading: Text("Connecting to Talos…")
      }
      // a signed-out window, or one signed in as a device this Mac has not pinned (#1362)
      if ConnectOffer.show(page: web.pageState, devicePinned: web.devicePinned) {
        Button(MacWords.connectThisMac) { SignInAction.start(model: model) }
      }
      Button(MacWords.disconnectThisMac) { web.forgetThisMac(config: model.supervisor.currentConfig()) }
    }
    if let phone = StatusMenuModel.connectPhoneTitle(setupDone: model.configured) {
      Button(phone) {
        if web.hasRelay {
          SignInAction.startPhone(model: model)
        } else {
          model.notice = MacSettingsText.noRelayYet
          SettingsRouter.open(.advanced) { openWindow(id: $0) }
        }
      }
    }
    Button(MacWords.quickMessage) { QuickCompose.shared.show(anchor: QuickCompose.shared.anchorProvider?()) }
      .keyboardShortcut("n")
    Toggle("Show Talos character", isOn: $companionOn)
    if companionOn {
      // The keyboard path to everything in the tray (spec 4.2). The menu redraws when `trayRevision` bumps.
      Menu("Talos character: status") {
        let tray = companion.trayContent()
        if let h = tray.headline { Text(h) }
        ForEach(Array(tray.rows.enumerated()), id: \.offset) { _, r in
          Button("\(r.title): \(r.word)") { companion.openRow(r) }
        }
        if tray.more > 0 { Button("+\(tray.more) more") { companion.openHome() } }
        if let f = tray.footer { Text(f) }
        if tray.offersOpenTalos { Button("Open Talos") { companion.openTalosFromMenu() } }
      }
    }
    if let until = companion.snoozedUntil {
      Button(MacSettingsText.snoozeEntry(until: until.formatted(date: .omitted, time: .shortened))) { companion.endSnooze() }
    }
    Divider()
    // another agent in the folder (or a leftover connector) is what blocks the start: the answer is here too, not only in Advanced.
    // Every line Stop will act on shows, not only the first; the card's reason above stays one line.
    let blockers = blockedBy
    let offer = blockers.flatMap(BlockedText.menuOffer)
    if let blockers, let offer {
      ForEach(Array(BlockedText.lines(blockers).enumerated()), id: \.offset) { _, line in Text(line) }
      switch offer {
      case .stopIt:
        Button(BlockedText.stopItButton) { model.stopOthersAndContinue() }
        Button(BlockedText.cancelButton) { model.cancelBlocked() }
      case .startAnyway:
        Button(BlockedText.startAnywayButton) { model.startAnyway() }
      }
    }
    if helper.quitStopping {
      EmptyView()  // #1865: "Quit and stop" is under way; the status line says stopping, and no Start or "You stopped your agent" contradicts it
    } else if let card {
      // ONE reason line above, ONE button here; a bounded wait or a reset shows no button and ends in a stated reason. A blocked start
      // whose answer the section above gives (Stop it, or Start anyway) adds no second button.
      if offer == nil, let action = card.action, let title = card.button { Button(title) { model.perform(action) }.disabled(!model.configured) }
    } else if model.mainOnSdk {
      // the bridge runs Main: no pane to start or stop from here
      if model.sdkStartOffered { Button(MacWords.startAgent) { model.startSdkMainFromMenu() } }
    } else if model.sessionIsUp {
      Button(MacWords.stopAgent) { model.stop() }.disabled(!model.configured || !model.supervisor.holdsSessionLock)
    } else {
      if !model.retryCannotWork {
        Button(model.failedStop ? "Try again" : MacWords.startAgent) { model.start() }.disabled(!model.configured)
      }
      if model.failedStop { Button("Start a new conversation") { model.startNewConversation() } }
    }
    Button(MacWords.restartAgent) { model.restartFromPress(site: .statusMenu) }.disabled(
      helper.quitStopping || !RestartAgentMenu.enabled(
        configured: model.configured, onSdk: model.mainOnSdk, sdkMainRunning: model.sdkMainRunningNow, helperStopped: model.sdkHelperStoppedNow, sessionIsUp: model.sessionIsUp, holdsSessionLock: model.supervisor.holdsSessionLock))
    Divider()
    Button("Settings…") {
      openWindow(id: "settings")
      NSApp.activate(ignoringOtherApps: true)
    }
    .keyboardShortcut(",")
    Button("Talos Help") { HelpRouter.open(model: model) { openWindow(id: $0) } }
    Button(MacWords.quickMessageShortcut) { SettingsRouter.open(.general) { openWindow(id: $0) } }
    // Only a Mac that still needs setup has the screens; an existing install never sees them again
    if OnboardingMarker.isNeeded(configured: model.configured, pending: OnboardingMarker.isPending(home: NSHomeDirectory())) {
      Button(OnboardingCopy.menuSetUp) {
        openWindow(id: "onboarding")
        NSApp.activate(ignoringOtherApps: true)
      }
    }
    Button(MacWords.privacyAndAccess) { SettingsRouter.open(.access) { openWindow(id: $0) } }
    Divider()
    Button("About Talos") {
      openWindow(id: "about")
      NSApp.activate(ignoringOtherApps: true)
    }
    Button(updates.menuDot ? "\u{25CF} " + updates.menuTitle : "Check for Updates\u{2026}") {
      updates.menuChoice()
    }
    if allowUpdates.pending != nil {
      Button("Allow updates\u{2026}") { allowUpdates.showAgain() }
    }
    AdvancedMenuItems(model: model, openWindow: { openWindow(id: $0) }, sdk: status.sdk)
    Divider()
    if model.hostKind == .tmux {
      Button(MacWords.quitKeepsAgent) { model.quitFromMenu() }
      .keyboardShortcut("q")
      Button(MacWords.quitAndStop) { model.stopThenQuit() }.disabled(model.sessionIsUp && !model.supervisor.holdsSessionLock)
    } else {
      Button(MacWords.quitStopsAgent) { model.stopThenQuit() }
      .keyboardShortcut("q")
    }
  }
}
