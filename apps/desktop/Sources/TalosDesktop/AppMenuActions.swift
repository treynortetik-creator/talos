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

/// Opens Settings, always in the Talos window: every door lands here (`SettingsDoor`).
@MainActor
enum SettingsRouter {
  /// Opens a window of the app by its id, for a view that is in no SwiftUI scene. Set once the app is up.
  static var openWindow: ((String) -> Void)?
  /// When the page was last asked for Settings, and when it last asked this app for something of This Mac.
  private static var asked = -Double.infinity, heard = -Double.infinity
  static func pageShowed() { heard = Monotonic.now() }

  /// `tab`: one of the five tabs of this Mac. nil: plain "Settings". `waited`: the page had its moment to load. `join`: with the Join a server
  /// sheet; any other way in forgets a request for it that Setup never took.
  static func open(_ tab: SettingsNavigator.Tab? = nil, web: WebController = .shared, waited: Bool = false, join: Bool = false) {
    if !waited { SettingsNavigator.shared.joinRequested = join }
    if let tab { SettingsNavigator.shared.selected = tab }
    let up = SettingsCover.shared
    if up.isShown {
      web.show()
      if up.view.window === web.settingsWindow { return }
      up.close()  // it stayed in a window that has since been replaced
    }
    let now = Monotonic.now()
    let facts = SettingsDoor.Facts(
      hasRelay: web.hasRelay, servesMac: web.pageHasMacSettings, moved: MovedAwayController.shared.moved != nil,
      partShows: web.macPanel.isShown,
      sinceAsked: !waited && web.window?.isVisible == true ? now - asked : .infinity, page: web.pageState)
    switch SettingsDoor.choose(tab: tab?.rawValue, facts) {
    case .page(let path):
      asked = now
      let there = web.webView?.url?.absoluteString.hasSuffix(path) == true
      web.show()
      web.sendWhenReady(.navigate(path: path), reveal: false)
      guard tab != nil, !there else { return }
      // a named tab must not depend on the page: nothing of this Mac after 3 s, and the app shows the tab itself
      Task {
        try? await Task.sleep(for: .seconds(3))
        if asked == now, heard < now, !web.macPanel.isShown, web.window?.isVisible == true { cover(tab, web) }
      }
    case .waitThenCover where !waited:
      asked = now
      web.show()
      Task {
        for _ in 0..<20 where web.pageState == .loading { try? await Task.sleep(for: .milliseconds(100)) }
        if asked == now { open(tab, web: web, waited: true) }
      }
    case .cover, .waitThenCover: cover(tab, web)
    }
  }

  private static func cover(_ tab: SettingsNavigator.Tab?, _ web: WebController) {
    web.show()  // and the cover in the same turn: what is under it does not flash
    SettingsCover.shared.open(tab, model: .current, in: web.settingsWindow)
  }

  /// "Add invite link" and "Use another server": Setup, with the Join a server sheet up (`SettingsView` takes the request).
  static func join(web: WebController = .shared) {
    open(.setup, web: web, join: true)
  }

  /// "Take over a running agent": the Setup tab, then the search. The menu bar and the setup checklist both come
  /// through here.
  static func openAdopt(model: SupervisorController) {
    Self.open(.setup)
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
  static func perform(_ a: AppMenuSpec.Action, model: SupervisorController, web: WebController = .shared, open: (String) -> Void) {
    func window(_ id: String) {
      open(id)
      NSApp.activate(ignoringOtherApps: true)
    }
    switch a {
    case .settings: SettingsRouter.open(web: web)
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
    case .companionToggle: CompanionController.shared.isEnabled.toggle()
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
        let crashed = RelaunchWatchdog.isAfterCrash(CommandLine.arguments)
        let wasOpen = UserDefaults.standard.bool(forKey: LaunchWindowGate.openKey)
        UserDefaults.standard.set(false, forKey: LaunchWindowGate.openKey)
        let open = self?.launchGate.shouldOpen(
          enabled: crashed ? wasOpen : start.config.openWindowAtLaunch, setUp: start.hasFile,
          rescueRelaunch: RelaunchWatchdog.isRelaunch(CommandLine.arguments),
          setupHolds: SetupHold.holds(.unasked))
        if open == true { web.show(behind: crashed) }
      }
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    MainActor.assumeIsolated { if !flag || SetupHold.holds(.unasked) { AppMenu.shared.reopen() } }
    return true
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    // A quit from the Dock (or Activity Monitor) is the owner getting rid of Talos; macOS's Quit & Reopen is not.
    let sender = QuitSender.bundleId()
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
