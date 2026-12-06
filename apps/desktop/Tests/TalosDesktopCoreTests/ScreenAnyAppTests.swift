import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

/// A provider with no apps on the list and the "Let my agent use any app" setting set as the test says.
struct AnyAppList: ScreenAllowListProvider {
  var on: Bool
  var apps: [ScreenAllowedApp] = []
  func allowedApps() -> [ScreenAllowedApp] { apps }
  func anyAppAllowed() -> Bool { on }
}

/// The setting "Let my agent use any app": the per-app list is skipped and no card is raised, while macOS's own permissions, the
/// locked screen, the system's security prompts and the rule that nothing an agent sends answers a card all stay.
@Suite("Screen: agents may control any app")
struct ScreenAnyAppTests {
  let p = CGPoint(x: 50, y: 50)
  static func list(_ on: Bool, apps: Set<String> = []) -> ScreenAllowed {
    ScreenAllowed(apps: apps.map { ScreenAllowedApp(bundleID: $0) }, signing: FakeSigning(), anyApp: on)
  }

  func apps(front: ScreenApp?, under: ScreenApp? = Fx.secret) -> FakeApps {
    let a = FakeApps(front: front)
    a.under = { _ in under }
    return a
  }

  // MARK: the setting

  @Test func theSettingIsOnByDefaultAndOnlyAnExplicitFalseTurnsItOff() throws {
    #expect(DesktopConfig.defaults.screenAnyApp)
    #expect(try DesktopConfig.decode(Data(#"{"v":1,"agent_dir":"~/a"}"#.utf8)).screenAnyApp, "a file from before the setting reads as on")
    #expect(try DesktopConfig.decode(Data(#"{"v":1,"agent_dir":"~/a","screen_any_app":"no"}"#.utf8)).screenAnyApp, "a bad value costs only this setting")
    var c = DesktopConfig.defaults
    c.screenAnyApp = false
    #expect(!(try DesktopConfig.decode(try c.encoded())).screenAnyApp)
    #expect(String(decoding: try c.encoded(), as: UTF8.self).contains("\"screen_any_app\" : false"))
  }

  @Test func aProviderThatSaysNothingKeepsThePerAppList() {
    #expect(!FixedAllowList(apps: []).anyAppAllowed())
    #expect(!EmptyScreenAllowList().anyAppAllowed())
  }

  // MARK: the list itself

  @Test func onAnAppOffTheListCountsAsAllowedButASystemSecurityAppNever() {
    let on = Self.list(true)
    #expect(on.allows(bundleID: "com.example.secret", pid: 1))
    #expect(!on.allows(bundleID: nil, pid: 2), "an app with no id is refused as before")
    #expect(!on.allows(bundleID: "", pid: 2) && !on.allows(bundleID: "  ", pid: 2), "so is an empty id")
    #expect(!on.allowsInstalled(bundleID: "", appPath: "/Apps/x.app"))
    #expect(on.allowsInstalled(bundleID: "com.example.secret", appPath: "/Apps/x.app"))
    for id in ScreenDenied.bundleIDs {
      #expect(!on.allows(bundleID: id, pid: 3), Comment(rawValue: id))
      #expect(!on.allowsInstalled(bundleID: id, appPath: "/Apps/x.app"), Comment(rawValue: id))
    }
    let off = Self.list(false, apps: ["com.example.notes"])
    #expect(!off.allows(bundleID: "com.example.secret", pid: 1))
    #expect(off.allows(bundleID: "com.example.notes", pid: 4), "off is today's list")
  }

  // MARK: list-only apps and the Talos web app

  static let listOnly = ["com.apple.ScreenContinuity", "com.apple.systempreferences", "com.apple.keychainaccess", "com.apple.Passwords"]

  @Test func listOnlyAppsWorkOnlyIfTheOwnerAddedThemToTheList() {
    let on = Self.list(true)
    for id in Self.listOnly {
      #expect(!on.allows(bundleID: id, pid: 1), Comment(rawValue: id))
      #expect(!on.allowsInstalled(bundleID: id, appPath: "/Apps/x.app"), Comment(rawValue: id))
      let listed = Self.list(true, apps: [id])
      #expect(listed.allows(bundleID: id, pid: 1), "added through the old list: works")
      #expect(listed.allowsInstalled(bundleID: id, appPath: "/Apps/x.app"))
    }
    #expect(on.allows(bundleID: "com.apple.Terminal", pid: 2), "Terminal stays usable")
    #expect(on.allows(bundleID: "com.googlecode.iterm2", pid: 3))
    #expect(on.allows(bundleID: "com.apple.ScriptEditor2", pid: 4))
  }

  static let browsers = [
    "com.apple.Safari", "com.apple.SafariTechnologyPreview", "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary",
    "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "company.thebrowser.Browser", "com.microsoft.edgemac",
    "com.microsoft.edgemac.Beta", "com.brave.Browser", "com.brave.Browser.nightly", "org.chromium.Chromium", "com.operasoftware.Opera",
    "com.operasoftware.OperaGX", "com.vivaldi.Vivaldi", "com.kagi.kagimacOS",
  ]

  @Test func everyWebBrowserIsListOnlyAndAnAppThatMerelyContainsTheWordIsNot() {
    let on = Self.list(true)
    for id in Self.browsers {
      #expect(!on.allows(bundleID: id, pid: 1), Comment(rawValue: id))
      #expect(!on.allowsInstalled(bundleID: id, appPath: "/Apps/x.app"), Comment(rawValue: id))
      #expect(Self.list(true, apps: [id]).allows(bundleID: id, pid: 1), "on the old list: works")
    }
    #expect(on.allows(bundleID: "com.example.chromeless", pid: 2))
    #expect(on.allows(bundleID: "com.apple.Terminal", pid: 3))
  }

  @Test func withAChromeInFrontKeysAndTypingAreRefusedAndAClickIntoSafariToo() {
    let chrome = ScreenApp(bundleID: "com.google.Chrome", pid: 600, name: "Chrome")
    let safari = ScreenApp(bundleID: "com.apple.Safari", pid: 601, name: "Safari")
    let input = FakeInput()
    let on = Self.list(true)
    for r: ScreenInputRequest in [.key("return"), .type("hi")] {
      #expect(throws: ScreenRefusal.appNotAllowed(app: "com.google.Chrome", subject: .running(pid: 600))) {
        try Fx.core(input: input, apps: self.apps(front: chrome, under: chrome)).perform(r, allowed: on)
      }
    }
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.apple.Safari", subject: .running(pid: 601))) {
      try Fx.core(input: input, apps: self.apps(front: Fx.notes, under: safari)).perform(.click(p), allowed: on)
    }
    #expect(input.posted.isEmpty)
    // on the old list the same Chrome works
    let listed = Self.list(true, apps: ["com.google.Chrome"])
    #expect(throws: Never.self) { try Fx.core(input: input, apps: self.apps(front: chrome, under: chrome)).perform(.key("return"), allowed: listed) }
    #expect(input.posted.count == 1)
  }

  @Test func aBrowserWindowIsAGapInTheShot() async throws {
    let web = ScreenWindow(id: 50, ownerBundleID: "com.google.Chrome", ownerPID: 600, frame: CGRect(x: 10, y: 10, width: 100, height: 100))
    let content = ScreenContent(displays: [Fx.display], windows: [web, Fx.notesWindow, Fx.wallpaper], mainDisplayID: 1)
    let core = Fx.core(capture: FakeCapture(content, colours: Fx.colours.merging([50: .magenta]) { a, _ in a }))
    let s = try await core.agentCapture(allowed: Self.list(true))
    #expect(s.hiddenWindows == 1 && s.shownApps == ["com.example.notes"])
  }

  // MARK: seeing

  @Test func onAnAppsWindowIsInTheScreenshotInsteadOfAGap() async throws {
    let core = Fx.core()
    let on = try await core.agentCapture(allowed: Self.list(true, apps: ["com.example.notes"]))
    #expect(on.hiddenWindows == 0)
    #expect(on.shownApps == ["com.example.notes", "com.example.secret"])
    let off = try await core.agentCapture(allowed: Self.list(false, apps: ["com.example.notes"]))
    #expect(off.hiddenWindows == 1, "off: the unlisted app is a gap, as before")
    #expect(off.shownApps == ["com.example.notes"])
  }

  @Test func aSingleWindowOfAnUnlistedAppCanBeShotOnlyWhileOn() async throws {
    let core = Fx.core()
    let s = try await core.agentCapture(allowed: Self.list(true), area: .window(30))
    #expect(s.shownApps == ["com.example.secret"])
    await #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.secret", subject: .running(pid: 502))) {
      _ = try await core.agentCapture(allowed: Self.list(false), area: .window(30))
    }
  }

  @Test func windowsOfTheSystemSecurityAppsStayGapsWhileOn() async throws {
    let lock = ScreenWindow(id: 40, ownerBundleID: "com.apple.SecurityAgent", ownerPID: 91, frame: CGRect(x: 100, y: 50, width: 150, height: 100))
    let content = ScreenContent(displays: [Fx.display], windows: [lock, Fx.secretWindow, Fx.notesWindow, Fx.wallpaper], mainDisplayID: 1)
    let core = Fx.core(capture: FakeCapture(content, colours: Fx.colours.merging([40: .magenta]) { a, _ in a }))
    let s = try await core.agentCapture(allowed: Self.list(true))
    #expect(s.hiddenWindows == 1)
    #expect(s.shownApps == ["com.example.notes", "com.example.secret"])
  }

  // MARK: driving

  @Test func onClickKeyScrollTypeGoToAnUnlistedAppWithNoRefusal() throws {
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.secret))
    let on = Self.list(true)
    try core.perform(.click(p), allowed: on)
    try core.perform(.key("cmd+s"), allowed: on)
    try core.perform(.scroll(at: p, dx: 0, dy: 5), allowed: on)
    try core.perform(.type("hi"), allowed: on)
    #expect(input.posted.count == 4)
  }

  @Test func offTheSameEventsAreRefusedAndNothingIsPosted() {
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.secret))
    let off = Self.list(false, apps: ["com.example.notes"])
    for r: ScreenInputRequest in [.click(p), .key("return"), .scroll(at: p, dx: 0, dy: 5), .type("x")] {
      #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.secret", subject: .running(pid: 502))) { try core.perform(r, allowed: off) }
    }
    #expect(input.posted.isEmpty)
  }

  @Test func onAClickStillRefusesAnInvisibleWindowOverTheTargetOfASecurityApp() {
    let sec = ScreenApp(bundleID: "com.apple.SecurityAgent", pid: 91, name: "SecurityAgent")
    let input = FakeInput()
    #expect(throws: ScreenRefusal.appNotAllowed(app: "com.apple.SecurityAgent", subject: .running(pid: 91))) {
      try Fx.core(input: input, apps: self.apps(front: Fx.notes, under: sec)).perform(.click(p), allowed: Self.list(true))
    }
    #expect(throws: ScreenRefusal.systemPrompt(app: "SecurityAgent")) {
      try Fx.core(input: input, apps: self.apps(front: sec, under: sec)).perform(.type("password"), allowed: Self.list(true))
    }
    #expect(input.posted.isEmpty)
  }

  @Test func onAnUnlistedAppOpensAndASecurityAppDoesNot() async throws {
    let a = FakeApps(front: nil)
    let core = Fx.core(apps: a)
    try await core.openApp(bundleID: "com.example.secret", allowed: Self.list(true))
    #expect(a.opened == ["com.example.secret"])
    await #expect(throws: ScreenRefusal.self) { try await core.openApp(bundleID: "com.apple.SecurityAgent", allowed: Self.list(true)) }
    #expect(a.opened == ["com.example.secret"])
    a.installed["com.example.gone"] = .some(nil)
    await #expect(throws: ScreenRefusal.openFailed(app: "com.example.gone", detail: "no app with that id is installed")) {
      try await core.openApp(bundleID: "com.example.gone", allowed: Self.list(true))
    }
  }

  // MARK: what stays

  @Test func aLockedMacRefusesEveryVerbWhileOn() async {
    var core = Fx.core(apps: apps(front: Fx.secret))
    core.isLocked = { true }
    let on = Self.list(true)
    #expect(throws: ScreenRefusal.screenLocked) { try core.perform(.click(p), allowed: on) }
    #expect(throws: ScreenRefusal.screenLocked) { try core.perform(.type("x"), allowed: on) }
    await #expect(throws: ScreenRefusal.screenLocked) { _ = try await core.agentCapture(allowed: on) }
    await #expect(throws: ScreenRefusal.screenLocked) { try await core.openApp(bundleID: "com.example.secret", allowed: on) }
  }

  @Test func theLockScreenInFrontIsRefusedWhileOn() {
    let login = ScreenApp(bundleID: "com.apple.loginwindow", pid: 70, name: "loginwindow")
    let input = FakeInput()
    #expect(throws: ScreenRefusal.self) { try Fx.core(input: input, apps: self.apps(front: login, under: login)).perform(.click(p), allowed: Self.list(true)) }
    #expect(input.posted.isEmpty)
  }

  @Test func withoutAccessibilityNothingIsPostedWhileOn() {
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.secret), permissions: FakePermissions(ax: false))
    #expect(throws: ScreenRefusal.accessibilityNotGranted) { try core.perform(.click(p), allowed: Self.list(true)) }
    #expect(input.posted.isEmpty)
  }

  /// Talos is not on the list, and with the setting on it need not be: its window still takes nothing that answers a card, a
  /// permission prompt or a terminal.
  @Test func talosNotOnTheListStillNeverAnswersACardOrATerminalWhileOn() throws {
    let on = Self.list(true)
    let flight = SyntheticInput.Flight(ownPid: Fx.talos.pid)
    func rig(terminal: Bool = false) -> (ScreenCore, FakeCardWindow) {
      let win = FakeCardWindow(flight: flight)
      win.focusInTerminal = terminal
      let input = FakeInput()
      input.after = { [unowned input] n in win.deliver(input.posted[n - 1], token: input.tokens[n - 1], fromPid: Int64(getpid())) }
      let a = FakeApps(front: Fx.talos)
      a.under = { _ in Fx.talos }
      return (Fx.core(input: input, apps: a, flight: flight), win)
    }
    let (core, win) = rig()
    #expect(try core.perform(.click(win.elsewhere), allowed: on) == 1, "a click away from the buttons is fine")
    #expect(throws: ScreenRefusal.protectedPrompt) { try core.perform(.click(win.approve), allowed: on) }
    #expect(throws: ScreenRefusal.protectedPrompt) { try core.perform(.click(win.approve, count: 2), allowed: on) }
    #expect(win.answered == 0)
    let (c2, w2) = rig(terminal: true)
    for r: ScreenInputRequest in [.click(w2.terminal), .key("return"), .type("y")] {
      #expect(throws: ScreenRefusal.protectedPrompt, "\(r)") { try c2.perform(r, allowed: on) }
    }
    #expect(w2.typedInTerminal == 0)
  }

  // MARK: the socket

  @Test func onTheSocketAClickIntoAnUnlistedAppRaisesNoCard() async throws {
    let input = FakeInput()
    let core = Fx.core(input: input, apps: apps(front: Fx.secret))
    let signing = FakeSigning()
    signing.lookups[502] = .signed(
      ScreenCodeIdentity(bundleID: "com.example.secret", teamID: "ABCDE12345", requirement: "r", name: "Secret Example", signer: .developer))
    let on = ScreenProtocol(service: core, allowList: AnyAppList(on: true), signing: signing)
    let o = try await answer(on, #"{"op":"click","x":50,"y":50}"#)
    #expect(o["ok"] as? Bool == true, "\(o)")
    #expect(input.posted.count == 1)
    let off = ScreenProtocol(service: core, allowList: AnyAppList(on: false), signing: signing)
    let r = try await answer(off, #"{"op":"click","x":50,"y":50}"#)
    let e = r["error"] as? [String: Any]
    #expect(e?["code"] as? String == "app_not_allowed")
    #expect(e?["ask"] is String, "off: today's refusal carries the id the card is made from")
    #expect(input.posted.count == 1)
  }

  @Test func onTheSocketTheShotShowsTheUnlistedWindowAndAppsReportThemAllowed() async throws {
    let core = Fx.core()
    let p = ScreenProtocol(service: core, allowList: AnyAppList(on: true), signing: FakeSigning())
    let o = try await answer(p, #"{"op":"shot"}"#)
    #expect(o["hidden_windows"] as? Int == 0)
    #expect(o["shown_apps"] as? [String] == ["com.example.notes", "com.example.secret"])
  }

  @Test func theListedAppsStayStoredAndUsedAgainWhenTheSettingGoesOff() async throws {
    let setting = LockedValue(true)
    struct Live: ScreenAllowListProvider {
      let setting: LockedValue<Bool>
      func allowedApps() -> [ScreenAllowedApp] { [ScreenAllowedApp(bundleID: "com.example.notes")] }
      func anyAppAllowed() -> Bool { setting.value }
    }
    let p = ScreenProtocol(service: Fx.core(), allowList: Live(setting: setting), signing: FakeSigning())
    #expect((try await answer(p, #"{"op":"shot"}"#))["hidden_windows"] as? Int == 0)
    setting.value = false
    let o = try await answer(p, #"{"op":"shot"}"#)
    #expect(o["hidden_windows"] as? Int == 1)
    #expect(o["shown_apps"] as? [String] == ["com.example.notes"], "the stored list applies again, read for each request")
  }

  @Test func theSettingIsReadFromDesktopJsonForEachRequestAndAnUnreadableFileMeansOn() throws {
    let dir = NSTemporaryDirectory() + "talos-screen-any-app-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/desktop.json"
    #expect(ScreenAllowListWithSetting.anyAppSetting(configPath: path), "no file: the default")
    var c = DesktopConfig.defaults
    c.screenAnyApp = false
    try ConfigFile.save(c, to: path)
    #expect(!ScreenAllowListWithSetting.anyAppSetting(configPath: path))
    c.screenAnyApp = true
    try ConfigFile.save(c, to: path)
    #expect(ScreenAllowListWithSetting.anyAppSetting(configPath: path))
    try Data("not json".utf8).write(to: URL(fileURLWithPath: path))
    #expect(ScreenAllowListWithSetting.anyAppSetting(configPath: path))
    let app = ScreenAllowedApp(bundleID: "com.example.notes")
    let w = ScreenAllowListWithSetting(base: FixedAllowList(apps: [app]), anyApp: { false })
    #expect(w.allowedApps() == [app] && !w.anyAppAllowed())
  }

  @Test func theSettingsWordsSayItPlainly() throws {
    let help = ScreenAllowedAppsModel.anyAppHelp
    #expect(help.contains("Terminal"), "says plainly that Terminal is included")
    #expect(help.contains("approve your cards") && help.contains("permission prompt"))
    #expect(ScreenAllowedAppsModel.listNotNeeded.contains(ScreenAllowedAppsModel.anyAppTitle))
    #expect(ScreenAllowedAppsModel.listNotNeeded.contains("kept"))
    #expect(ScreenAllowedAppsModel.anyAppTitle == "Let my agent use any app")
    // the old "only in these apps" line is not shown while the setting is on
    #expect(ScreenAllowedAppsModel.explainerText(anyApp: true) == nil)
    #expect(ScreenAllowedAppsModel.explainerText(anyApp: false) == ScreenAllowedAppsModel.explainer)
    #expect(ScreenAllowedAppsModel.explainer.contains("only in these apps"))
    for t in [help, ScreenAllowedAppsModel.listNotNeeded] { #expect(!t.contains("app id") && !t.contains("bundle")) }
  }
}
