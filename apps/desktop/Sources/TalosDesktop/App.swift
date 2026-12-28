import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

@main
enum Entry {
  static func main() {
    if CommandLine.arguments.contains("--selftest") {
      exit(SelfTest.run())
    }
    // the one line after an update the guard gave up on (UpdateGaveUpCLI.swift): that argument alone, or nothing at all
    if CommandLine.arguments.contains(UpdateGaveUp.argument) {
      exit(Array(CommandLine.arguments.dropFirst()) == [UpdateGaveUp.argument] ? UpdateGaveUpCLI.run() : 2)
    }
    // the read-only report of what an update would restart: before anything of the app starts (UpdateCheckCLI.swift)
    if CommandLine.arguments.dropFirst().first == "--update-check" {
      let rest = Array(CommandLine.arguments.dropFirst(2))
      exit(MainActor.assumeIsolated { UpdateCheckCLI.run(rest) })
    }
    TalosApp.main()
  }
}

/// The menu bar item, and the windows: this Mac's settings (General, Agent, Accounts, Permissions, Setup) and the setup
/// checklist. Help is not a window: it is a page in the Talos window (`HelpRouter`).
struct TalosApp: App {
  // SwiftUI rebuilds the menu at the top of the screen each time this body runs again, and the body runs again each time
  // something the App observes publishes. So the App observes nothing (no @StateObject, no @ObservedObject): the menu bar label
  // and the menu under the Talos head are views that observe what they show themselves (`MenuBarLabel`, `StatusMenuContent`),
  // and the windows do the same. `MenuSceneSourceTests` keeps it so.
  private let modelOnce: LazyOnce<SupervisorController>
  /// Hears the app's quit for what setup started.
  @MainActor private static var setupChildrenQuit: NSObjectProtocol?
  private var model: SupervisorController { modelOnce.value }
  private var status: StatusCoordinator { .shared }
  private var web: WebController { .shared }
  private var updates: UpdateController { .shared }
  private var allowUpdates: CloneConfirmCenter { .shared }
  @Environment(\.openWindow) private var openWindow
  @NSApplicationDelegateAdaptor(TalosAppDelegate.self) private var appDelegate

  init() {
    // First of all, before the supervisor, the web server or any window: a temporary or out-of-place copy cannot update itself or
    // start at login, so it asks to move into ~/Applications (a yes, or another Talos already running, quits this copy here).
    AppMovePrompt.runIfNeeded()
    // A desktop.json whose agent folder is gone is set aside first (#1362), so the app starts as it does with no file.
    StaleConfig.setAside(configPath: SupervisorController.configPath, home: NSHomeDirectory())
    // A fresh install (no desktop.json yet) starts with the companion and the Dock icon on; checked before anything makes the file.
    AutoSetup.seedFreshInstall(.standard, isFresh: !FileManager.default.fileExists(atPath: SupervisorController.configPath))
    // Without desktop.json, settings changed before setup come back (U8): the same start the controller makes.
    let start = SupervisorController.startupConfig(store: DefaultsStore())
    let cfg = start.config
    // New = no desktop.json and no supervisor.json THIS app stamped in the Talos home (a leftover one is not an upgrade, #1362); nothing above made either file.
    let appHome = SupervisorController.talosHome(cfg: cfg, env: ProcessInfo.processInfo.environment)
    let isNewInstall = NewInstall.isNew(desktopJson: SupervisorController.configPath, supervisorJson: appHome + "/supervisor.json")
    // before anything can show the big window: it stays out of the way of an unfinished setup
    SetupHold.holds = { door in
      OnboardingLaunch.holdsMainWindow(
        home: NSHomeDirectory(), configured: FileManager.default.fileExists(atPath: SupervisorController.configPath), door: door)
    }
    _ = SetupResume.load(home: NSHomeDirectory())  // an invite link past its time goes at launch, setup opened or not
    // what setup downloads and installs ends with Talos, and a crash's leftovers are found again
    SetupChildren.shared.keepNotes(in: AutoSetup.appFolder(home: NSHomeDirectory()))
    Self.setupChildrenQuit = PhoneSignInQuit.observe { SetupChildren.shared.endAll() }
    // A Mac without Apple's developer tools has no python3 but their stub: the app's own is copied to <Talos home>/python in the
    // background, and every launch's environment names it (`BundledPython.current`). With the tools, nothing changes.
    if let tree = PythonInstaller.appTree(toolsInstalled: { CloneProvisioner.commandLineToolsInstalled() }) {
      let python = PythonProvision(PythonInstaller(bundledTree: tree, appHome: appHome), log: { DesktopLog.setup($0) })
      BundledPython.live = python.live(cltInstalled: { CloneProvisioner.commandLineToolsInstalled() })
      python.start()
    }
    WebController.shared.configure(relayUrl: cfg.relayUrl, configEnv: cfg.env)
    KeepAwake.shared.start(enabled: cfg.keepAwakeOnAC)
    WebController.shared.prepare()
    HotkeyController.shared.bootstrap(configured: cfg.hotkeys.compose)
    HotkeyController.capture.bootstrap(configured: cfg.hotkeys.capture)
    SupervisorController.launchTrust = KeychainLaunchTrust()  // the app seals the confirmed launch with its Keychain key; tests keep the in-memory store
    // Made at the first body (below), once, as the `@StateObject` did: not here in `init` (NSApp is nil there), and not when the menu
    // is first opened, because the Terminal screen in the Talos window reads it from the first launch.
    modelOnce = LazyOnce { SupervisorController(newInstall: isNewInstall) }
  }

  /// Reveals the bridge's log in Finder. With no log yet, says so in the menu instead of doing nothing.
  static func openLog(model: SupervisorController) {
    let path = model.bridgeLogPath
    if FileManager.default.fileExists(atPath: path) {
      if model.notice.hasPrefix(SupervisorNotice.noLogYet) { model.notice = "" }
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
    } else {
      model.notice = SupervisorNotice.noLogNotice(path: path)
    }
  }

  var body: some Scene {
    let model = self.model  // makes the controller now, at the first body (a declaration, so the scene builder takes it)
    MenuBarExtra {
      StatusMenuContent(
        model: model, web: web, status: status, updates: updates, allowUpdates: allowUpdates)
    } label: {
      MenuBarLabel(status: status)
        .task {
          web.openLocalSettings = { SettingsRouter.open(.setup) { openWindow(id: $0) } }
          web.openLocalJoin = {
            SettingsNavigator.shared.joinRequested = true
            SettingsNavigator.shared.selected = .setup
            SettingsRouter.openMacWindow { openWindow(id: $0) }  // that window puts the sheet up
          }
          web.signInToClaude = { model.showSignIn(startNow: true) }
          web.claudeSignedOut = { model.claudeSignInSeenGone }
          web.openSetup = { _ = SetupForward.takes(model: model, via: { openWindow(id: $0) }) }
          web.startLocalTalos = {
            if SetupForward.takes(model: model, via: { openWindow(id: $0) }) { return }
            if !model.configured || model.sessionIsUp || model.status.sdkMainUp || !model.start() {
              web.openLocalSettings?()
            }
          }
          status.start(model: model)
          // The menus beside the Apple logo (Settings… and Help live there). Never from `init`: NSApp is nil there.
          AppMenu.shared.host = AppMenu.Host(
            run: { a in AppMenuActions.perform(a, model: model, open: { openWindow(id: $0) }) },
            companionOn: { CompanionController.shared.isEnabled },
            signedIn: { WebController.shared.signedIn },
            offersSignIn: { WebController.shared.pageState.offersSignIn },
            hasRelay: { WebController.shared.hasRelay },
            canReload: { WebController.shared.webWindowIsFront },
            updateTitle: { UpdateController.shared.menuTitle },
            updateDot: { UpdateController.shared.menuDot })
          SettingsRouter.openWindow = { openWindow(id: $0) }
          UpdateController.shared.openWindow = { openWindow(id: "updates") }
          CaptureCoordinator.shared.openAccess = { SettingsRouter.open(.permissions) { openWindow(id: $0) } }
          AppMenu.shared.install()
          AppMenu.shared.keepInstalled()
          NewPairCodeRoute.asked = { SignInAction.restart(model: model) }
          model.installQuitHooks()
          // Never from TalosApp.init: NSApp is nil there. `openWindow` is a SwiftUI value, so hand the panel a closure for it.
          CompanionController.shared.start(
            inputs: { StatusCoordinator.shared.companionInputsNow },
            host: CompanionController.Host(
              openTalos: { WebController.shared.show() },
              openSettings: { SettingsRouter.openSettings { openWindow(id: $0) } },
              showCompose: { QuickCompose.shared.show(anchor: $0) },
              composeIsVisible: { QuickCompose.shared.isVisible },
              openPath: { path in
                // `web.show()`, then the navigation; it waits for the page if it is still loading.
                guard WebController.shared.hasRelay else {
                  model.notice = MacSettingsText.noRelayYet
                  SettingsRouter.open(.setup) { openWindow(id: $0) }
                  return
                }
                WebController.shared.show()
                WebController.shared.sendWhenReady(.navigate(path: path), reveal: false)
              },
              showTerminal: {
                TerminalWindowController.shared.attach(model: model)
                TerminalWindowController.shared.show()
              },
              requestReply: { WebController.shared.requestLastReply(thread: $0, completion: $1) },
              cancelReply: { WebController.shared.cancelLastReply() },
              postReplyBanner: { StatusCoordinator.shared.postReplyBanner(thread: $0, name: $1) },
              setRepliesFlag: { WebController.shared.setCompanionReplies($0, shown: $1, epoch: $2) }))
          status.onCompanionChange = { CompanionController.shared.inputsChanged() }
          WebController.shared.onPageReplaced = { CompanionController.shared.replies.pageRestarted() }
          // A menu-bar-only app has no top menu at all, so the policy follows the windows (Dock icon while one is open).
          ActivationPolicyController.shared.start()
          // a hello still pending is asked for again; then the launch rule decides (configured wins; the marker only matters for a half-done setup)
          let home = NSHomeDirectory()
          HelloDeliveryTimer.shared.start(model: model)
          if OnboardingLaunch.shouldOpen(
            configured: model.configured, pending: OnboardingMarker.isPending(home: home),
            shownThisRun: OnboardingShared.openedThisRun, dismissed: OnboardingDismissal.isSet(home: home))
          {
            OnboardingShared.openedThisRun = true
            openWindow(id: "onboarding")
            NSApp.activate(ignoringOtherApps: true)
          }
        }
    }
    // The Session, Permissions and Compose hotkey windows are gone: each was a copy of a Mac settings tab, and every door now
    // opens the tab itself (`SettingsRouter`).
    Window(MacSettingsText.windowTitle, id: "settings") { SettingsView(model: model) }
    Window(OnboardingCopy.windowTitle, id: "onboarding") { OnboardingWindowView(model: model) }
      .windowStyle(.hiddenTitleBar)
      .windowResizability(.contentSize)
    // The Advanced route for an existing agent folder: reached from the menu, never from setup.
    Window(OnboardingCopy.advancedTitle, id: "advanced-setup") { AdvancedSetupView(model: model) }
    Window("About Talos", id: "about") { AboutView(controller: UpdateController.shared) }
      .windowResizability(.contentSize)
      .commands { TalosAppCommands() }
    Window("Talos updates", id: "updates") { UpdateWindow(controller: UpdateController.shared) }
      .windowResizability(.contentSize)
  }
}

/// The Talos menu's own first two items, from SwiftUI's side: About opens OUR About window (never the stock panel) and Check for Updates
/// sits right below it. `AppMenu` (the menus built from `AppMenuSpec`) takes over the whole bar once the app is up; this is what the
/// bar shows before that, and what stands if it is ever swapped back, so the stock About panel cannot appear at any moment.
struct TalosAppCommands: Commands {
  @Environment(\.openWindow) private var openWindow

  var body: some Commands {
    CommandGroup(replacing: .appInfo) {
      Button("About Talos") {
        openWindow(id: "about")
        NSApp.activate(ignoringOtherApps: true)
      }
      Button(UpdateMenu.checkTitle) {
        UpdateController.shared.openWindow = { openWindow(id: "updates") }
        UpdateController.shared.menuChoice()
      }
    }
  }
}

extension SupervisorController {
  /// Start/Stop is one menu item: it says Stop while a session is starting, running or restarting.
  var sessionIsUp: Bool {
    switch status.phase {
    case .starting, .running, .cleaningUp, .waitingToRestart, .stopping: return true
    default: return false
    }
  }
}

extension SupervisorController {
  /// Where the bridge writes its log, from the current config and environment.
  var bridgeLogPath: String {
    BridgeLog.path(
      configEnv: supervisor.currentConfig().env, processEnv: ProcessInfo.processInfo.environment, home: NSHomeDirectory())
  }
}

extension SupervisorController {
  /// A notice disappears from the menu once it no longer describes the session: "press Enter" once nothing waits, a failure once
  /// a new start is under way (audit D41).
  var liveNotice: String {
    // It stands for the whole run, whatever else was said since (a Stop clears `notice`; this must not go with it).
    if status.configUnreadable { return SupervisorNotice.configUnreadable }
    let kind: SupervisorNotice.PhaseKind
    switch status.phase {
    case .running: kind = .running
    case .starting: kind = .starting
    case .stopped, .idle: kind = .stopped
    default: kind = .other
    }
    let logExists = notice.hasPrefix(SupervisorNotice.noLogYet) && FileManager.default.fileExists(atPath: bridgeLogPath)
    let shown = Self.following(notice, eventNotice: needsYouEventNotice, current: status.needsYou, popup: status.askHasPopup)
    return SupervisorNotice.isStale(
      shown, phase: kind, needsYou: status.needsYou != nil, logExists: logExists,
      // "You stopped your agent" is over wherever the agent runs, also while the app still has its own Stop on file
      agentBack: shown == SupervisorNotice.sdkStartOwnerStopped ? agentPlace.isUp : mainOnSdk && sdkMainRunningNow,
      onSdk: status.mainRuntime == .sdk && status.phase == .idle,
      newProcessUp: shown == SupervisorNotice.sdkRestartNotBack
        && SupervisorNotice.newProcessUp(sdkLiveData, before: sdkPidBeforeRestart, nowMs: Date().timeIntervalSince1970 * 1000))
      ? "" : shown
  }

  /// The failed stop the owner can act on: Try again / Start a new conversation (audit D41, D43).
  var failedStop: Bool {
    if case .stopped(let r) = status.phase { return r.isFailure }
    return false
  }

  /// Try again would resume the same missing conversation and fail the same way: only Start a new conversation helps.
  var retryCannotWork: Bool {
    if case .stopped(let r) = status.phase { return r.retryCannotWork }
    return false
  }
}
