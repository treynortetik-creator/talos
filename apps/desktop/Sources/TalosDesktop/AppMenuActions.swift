import AppKit
import SwiftUI
import TalosDesktopCore

extension SupervisorController {
  /// Quit from the top menu or the menu bar: with tmux the agent keeps running, so Talos detaches and quits; without it the
  /// quit goes through the same held, bounded stop as every other quit (`QuitCoordinator`).
  func quitFromMenu() {
    RelaunchGuard.shared.deliberateQuit()  // the owner asked: no rescue relaunch
    if hostKind == .tmux { supervisor.detach() }
    NSApp.terminate(nil)
  }
}

/// Opens this Mac's settings: every door lands here.
@MainActor
enum SettingsRouter {
  /// Opens a window of the app by its id, for a view that is in no SwiftUI scene. Set once the app is up.
  static var openWindow: ((String) -> Void)?

  /// A tab of this Mac's settings: in the page's Settings where the page has them, else in the Mac's own window.
  static func open(_ tab: SettingsNavigator.Tab, web: WebController = .shared, via open: (String) -> Void) {
    SettingsNavigator.shared.selected = tab
    guard web.pageHasMacSettings else { return openMacWindow(via: open) }
    web.show()
    web.sendWhenReady(.navigate(path: SettingsDoor.path(tab.rawValue)), reveal: false)
  }

  /// The Mac's own window on the tab used last. The menu keeps it for everybody the page cannot serve: with VoiceOver, Voice Control or a
  /// shared screen seven settings change only here.
  static func openMacWindow(via open: (String) -> Void) {
    open("settings")
    NSApp.activate(ignoringOtherApps: true)
  }

  /// Every plain "Settings" (the head menu, the top menu, the character): the page's own Settings, or the Mac window when the
  /// page cannot help (`SettingsDoor`).
  static func openSettings(web: WebController = .shared, via open: (String) -> Void) {
    switch SettingsDoor.choose(hasRelay: web.hasRelay, page: web.pageState) {
    case .page:
      web.show()
      web.sendWhenReady(.navigate(path: SettingsDoor.path), reveal: false)
    case .window: openMacWindow(via: open)
    }
  }

  /// "Take over a running agent": the Setup tab, then the search. The menu bar and the setup checklist both come
  /// through here.
  static func openAdopt(model: SupervisorController, via open: (String) -> Void) {
    Self.open(.setup, via: open)
    model.findSessionToAdopt()
  }
}

/// The app's side of `OnboardingLaunch.takesDoor`: the setup window comes to the front.
@MainActor
enum SetupForward {
  static func takes(model: SupervisorController, via open: (String) -> Void) -> Bool {
    OnboardingLaunch.takesDoor(configured: model.configured, pending: OnboardingMarker.isPending(home: NSHomeDirectory())) {
      open($0)
      NSApp.activate(ignoringOtherApps: true)
    }
  }
}

/// Help is a page in the Talos window (`HelpPage`): every door, the top menu, the menu bar and the setup checklist, opens it here.
@MainActor
enum HelpRouter {
  static func open(model: SupervisorController, via open: (String) -> Void, web: WebController = .shared) {
    if SetupForward.takes(model: model, via: open) { return }
    switch HelpPage.plan(hasRelay: web.hasRelay) {
    case .showPage(let path):
      web.show()
      // queued until the page is ready, so a Help opened while the window is still loading lands once it has
      web.sendWhenReady(.navigate(path: path), reveal: false)
    case .askAgent:
      NSApp.activate(ignoringOtherApps: true)
      let ask = RemoveTalos.alert(HelpPage.askTitle, HelpPage.askBody, [HelpPage.askButton, "Cancel"])
      if ask.runModal() == .alertFirstButtonReturn { web.showLocalChat() }
    }
  }
}

/// What each top-menu item does.
@MainActor
enum AppMenuActions {
  /// The Window menu's "Show Companion": the same switch (`companion.enabled`) as the menu bar item, the setup screen
  /// and Settings.
  static func toggleCompanion(_ c: CompanionController = .shared) { c.isEnabled.toggle() }

  static func perform(_ a: AppMenuSpec.Action, model: SupervisorController, web: WebController = .shared, open: (String) -> Void) {
    func window(_ id: String) {
      open(id)
      NSApp.activate(ignoringOtherApps: true)
    }
    switch a {
    case .settings: SettingsRouter.openSettings(web: web, via: open)
    case .macWindow: SettingsRouter.openMacWindow(via: open)
    case .help: HelpRouter.open(model: model, via: open)
    case .setupChecklist:
      model.setAsideIfStale()  // a file that is no longer good opens the setup screens, not the folder checklist (#1362)
      window(OnboardingMarker.isNeeded(configured: model.configured, pending: OnboardingMarker.isPending(home: NSHomeDirectory())) ? "onboarding" : "advanced-setup")
    case .about: window("about")  // the Talos About window, never the stock panel
    case .checkForUpdates: UpdateController.shared.menuChoice()
    case .showTalos: if !SetupForward.takes(model: model, via: open) { web.show() }
    case .showTerminal:
      TerminalWindowController.shared.attach(model: model)
      TerminalWindowController.shared.show()
    case .quickCompose: QuickCompose.shared.show(anchor: QuickCompose.shared.anchorProvider?())
    case .companionToggle: toggleCompanion()
    case .signIn: SignInAction.start(model: model)
    case .signOut: SignOutAction.run(web: web)
    case .quit: model.quitFromMenu()
    case .reload: web.reloadFrontWindow()
    case .hide, .hideOthers, .showAll, .closeWindow, .minimize: break  // AppKit's own actions
    }
  }
}

/// Dock-icon click support: a menu-bar app has no windows to reopen unless asked. Also the one place every quit passes through,
/// and the one that can tell who asked.
final class TalosAppDelegate: NSObject, NSApplicationDelegate {
  /// Who asked for the quit, as a bundle id: read from the Apple event being handled. A test sets it.
  var quitSender: () -> String? = { QuitSender.bundleId() }

  private var launchGate = LaunchWindowGate()

  /// The main Talos window opens once per launch (a start at login too) when a relay is set up and the owner has not turned
  /// it off. It waits one turn of the run loop so the app's scenes exist first.
  func applicationDidFinishLaunching(_ notification: Notification) {
    AppRelaunch.launched(app: Bundle.main.bundlePath, support: SupervisorController.supportDir)
    PlainFailure.use(logPath: SupervisorController.auditPath)
    MainActor.assumeIsolated { SyntheticInputGuard.installMonitor() }
    MainActor.assumeIsolated { LoginItemController.shared.follow() }
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        let start = SupervisorController.startupConfig(store: DefaultsStore())
        let web = WebController.shared
        let open = self?.launchGate.shouldOpen(
          enabled: start.config.openWindowAtLaunch, setUp: start.hasFile,
          rescueRelaunch: RelaunchWatchdog.isRelaunch(CommandLine.arguments), setupHolds: SetupHold.holds(.unasked))
        if open == true { web.show() }
      }
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    MainActor.assumeIsolated { if !flag || SetupHold.holds(.unasked) { AppMenu.shared.reopen() } }
    return true
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    // A quit from the Dock (or Activity Monitor) is the owner getting rid of Talos; macOS's Quit & Reopen is not.
    let sender = quitSender()
    if RelaunchWatchdog.isDeliberateQuit(senderBundleId: sender) { MainActor.assumeIsolated { RelaunchGuard.shared.deliberateQuit() } }
    // The Dock's Quit, Cmd-Q (once held or pressed twice, see QuitHold), Activity Monitor and logout all arrive here: the same safe
    // stop for each (see QuitPlan).
    return MainActor.assumeIsolated {
      OnboardingShared.appQuitting = true  // the setup window going away with the app is not the owner closing it
      let answer = QuitCoordinator.shared.shouldTerminate()
      OnboardingShared.quitAnswered(goesAhead: answer != .terminateCancel)
      return answer
    }
  }
}

enum QuitSender {
  /// The app that sent the quit Apple Event being handled right now, nil when there is none (a quit from our own code).
  static func bundleId() -> String? {
    guard let ev = NSAppleEventManager.shared().currentAppleEvent,
      let pid = ev.attributeDescriptor(forKeyword: AEKeyword(keySenderPIDAttr))?.int32Value, pid > 0
    else { return nil }
    return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
  }
}
