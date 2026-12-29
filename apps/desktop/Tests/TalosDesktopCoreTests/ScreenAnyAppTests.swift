import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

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

  // MARK: seeing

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

  @Test func onAnUnlistedAppOpensAndASecurityAppDoesNot() async throws {
    let a = FakeApps(front: nil)
    let core = Fx.core(apps: a)
    try await core.openApp(bundleID: "com.example.secret", allowed: Self.list(true))
    #expect(a.opened == ["com.example.secret"])
    await #expect(throws: ScreenRefusal.self) { try await core.openApp(bundleID: "com.apple.SecurityAgent", allowed: Self.list(true)) }
    #expect(a.opened == ["com.example.secret"])
  }

  // MARK: what stays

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

  @Test func onStaysOnADamagedFileIsOffAndOnlyTheOwnersSwitchUndoesOff() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let path = h.dir + "/desktop.json"
    let now = { (s: ScreenAllowStore) in ScreenAllowListWithSetting.anyAppNow(configPath: path, store: s) }
    let start = { () -> ScreenAllowStore in
      let s = h.store()
      ScreenAllowListWithSetting.keepOff(configPath: path, store: s)
      return s
    }
    #expect(now(start()), "no file: the default")
    var on = DesktopConfig.defaults
    on.screenAnyApp = true
    try ConfigFile.save(on, to: path)
    #expect(now(start()), "on before the update stays on")
    try Data("not json".utf8).write(to: URL(fileURLWithPath: path))
    #expect(!now(start()), "a damaged file is off")
    try FileManager.default.removeItem(atPath: path)
    try ConfigFile.save(on, to: path)
    #expect(now(start()), "and on again once it is repaired")
    var off = on
    off.screenAnyApp = false
    try ConfigFile.save(off, to: path)
    #expect(!now(start()))
    try ConfigFile.save(on, to: path)
    let s = start()
    #expect(!now(s), "a file changed outside Talos does not undo the owner's off")
    #expect(s.setAnyAppOff(false) == nil && now(s) && now(start()), "the owner's switch does")
    let app = ScreenAllowedApp(bundleID: "com.example.notes")
    let w = ScreenAllowListWithSetting(base: FixedAllowList(apps: [app]), anyApp: { false })
    #expect(w.allowedApps() == [app] && !w.anyAppAllowed())
  }
}
