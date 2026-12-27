import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport
import WebKit

@testable import TalosDesktop
@testable import TalosSupervisor

// Mac settings get one home, with the real AppKit pieces. Runs only with TALOS_GUI_TESTS=1. Nothing here activates the app. The
// controller is built on the scratch HOME that `TmuxWorld.root` sets, and refuses to run on the real desktop.json.

@MainActor
private func scratchModel(_ store: SettingsStore = MemoryStore()) throws -> SupervisorController {
  cannotTakeTheKeyboard()
  _ = TmuxWorld.root
  TmuxWorld.hookBundle()
  try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
  try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
  return SupervisorController(store: store, socket: guiTestSocket)
}

/// A relaunch over the file Import just wrote only sees "a file" when `StaleConfig` (#1362) keeps it. Two things make it set the file aside:
/// the agent folder the default `desktop.json` names (`~/talos-agent`, under the scratch HOME) is missing, and the `setup_by` stamp is not a
/// version. Import stamps `SupervisorController.appVersion`, which is "dev" when the main bundle has no CFBundleShortVersionString (a test
/// run). This makes the folder and returns it; remove it at the end of the test. Call `stampLikeARelease()` after Import wrote the file.
@MainActor
private func makeDefaultAgentFolder() throws -> String {
  let dir = DesktopConfig.defaults.expandedAgentDir(home: NSHomeDirectory())
  try #require(dir.hasPrefix(TmuxWorld.root), "refusing to make the agent folder outside the scratch HOME")
  try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
  return dir
}

@MainActor
private func stampLikeARelease() throws {
  try #require(SetupStamp.write(version: "0.1.0", atPath: SupervisorController.configPath) == .written)
}

@MainActor
private func removeScratchConfig() {
  let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
  chmod(dir, 0o700)
  try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
}

@MainActor
@Suite("Local chat banner", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct LocalChatBannerGuiTests {
  @Test func noServerWindowShowsTheStripAndItsButtonOpensTheJoinStep() async throws {
    _ = NSApplication.shared
    cannotTakeTheKeyboard()
    var actions: [String] = []
    let local = LocalChatWindow(home: TmuxWorld.root + "/missing-chat-" + UUID().uuidString,
      start: { actions.append("start") }, joinServer: { actions.append("join") })
    defer { local.close() }
    local.show(checkRelay: {}, hasRelay: { false })
    let strip = try #require(local.bannerViewForTest)
    #expect(!local.bannerHiddenForTest)
    #expect(local.window?.titlebarAccessoryViewControllers.contains { $0.view === strip } == true)
    #expect(strip.arrangedSubviews.compactMap { ($0 as? NSTextField)?.stringValue } == [LocalChatBanner.message])
    let button = try #require(strip.arrangedSubviews.compactMap { $0 as? NSButton }.first)
    click(button)
    #expect(actions == ["join"])
  }
}

// MARK: Cmd-V without the web window's own Edit menu

@MainActor
@Suite("Cmd-V through the top menu", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct EditMenuGuiTests {
  func cmd(_ key: String, window: NSWindow) -> NSEvent {
    NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: window.windowNumber, context: nil,
      characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: 9)!
  }

  func allMenuItems(_ m: NSMenu) -> [NSMenuItem] { m.items.flatMap { [$0] + ($0.submenu.map(allMenuItems) ?? []) } }

  func snapshot(_ pb: NSPasteboard) -> [[(NSPasteboard.PasteboardType, Data)]] {
    (pb.pasteboardItems ?? []).map { item in item.types.compactMap { t in item.data(forType: t).map { (t, $0) } } }
  }
  func restore(_ saved: [[(NSPasteboard.PasteboardType, Data)]], to pb: NSPasteboard) {
    pb.clearContents()
    let items = saved.map { entries -> NSPasteboardItem in
      let i = NSPasteboardItem()
      for (t, d) in entries { i.setData(d, forType: t) }
      return i
    }
    if !items.isEmpty { pb.writeObjects(items) }
  }

  /// A real WKWebView in a real window, one text box focused. With AppMenu's Edit menu as the only one, Cmd-V pastes. The
  /// control: with no Edit menu at all it does not, so the test goes red if the menu stops doing the job.
  @Test func cmdVPastesIntoTheWebPageThroughAppMenuAlone() async throws {
    _ = NSApplication.shared
    cannotTakeTheKeyboard()
    let before = NSApp.mainMenu
    defer { NSApp.mainMenu = before }
    let am = AppMenu()
    am.host = AppMenu.Host(run: { _ in }, companionOn: { false }, signedIn: { false }, offersSignIn: { false }, hasRelay: { false })

    let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 120), configuration: WKWebViewConfiguration())
    let w = NSWindow(contentRect: wv.frame, styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false  // a window made in code is released by `close` by default, and AppKit then frees it twice
    w.animationBehavior = .none
    MacHomesScreensGuiTests.keep.append(w)  // never freed mid-test: AppKit may still be animating it
    w.contentView = wv
    wv.loadHTMLString("<html><body><input id='i' type='text' autofocus></body></html>", baseURL: URL(string: "https://example.invalid/"))
    w.orderFrontRegardless()
    w.makeKey()
    await pump(0.6)
    _ = try? await wv.evaluateJavaScript("document.getElementById('i').focus()")
    _ = w.makeFirstResponder(wv)

    let pb = NSPasteboard.general
    let saved = snapshot(pb)
    defer { restore(saved, to: pb) }
    let word = "pasted-\(UUID().uuidString.prefix(8))"
    pb.clearContents()
    pb.setString(word, forType: .string)

    func value() async -> String { (try? await wv.evaluateJavaScript("document.getElementById('i').value") as? String) ?? "?" }

    // control: no Edit menu, no paste
    NSApp.mainMenu = NSMenu(title: "Empty")
    _ = NSApp.mainMenu!.performKeyEquivalent(with: cmd("v", window: w))
    await pump(0.4)
    #expect(await value() == "", "without an Edit menu Cmd-V does nothing, so the next check means something")

    // AppMenu alone
    NSApp.mainMenu = am.build()
    #expect(NSApp.mainMenu?.items.map(\.title).filter { $0 == "Edit" }.count == 1, "exactly one Edit menu")
    let keyed = NSApp.mainMenu!.performKeyEquivalent(with: cmd("v", window: w))
    #expect(keyed, "the menu took the key")
    // This test process cannot be the active app (it must not take the keyboard from the owner's session), so AppKit has no key
    // window to route a nil-target action to. Do the routing by hand: find the item the key belongs to, check it has no target
    // of its own (so, running for real, it goes down the responder chain), and send its action to the web view's responder.
    let paste = try #require(allMenuItems(NSApp.mainMenu!).first { $0.keyEquivalent == "v" && $0.keyEquivalentModifierMask == .command })
    #expect(paste.target == nil && paste.action == #selector(NSText.paste(_:)))
    await pump(0.6)
    // where the window did become the key window, AppKit has routed it already: by hand as well, the word would stand there twice
    if await value() == "" { #expect(NSApp.sendAction(paste.action!, to: w.firstResponder, from: paste), "the page's view takes paste:") }
    await pump(0.6)
    let got = await value()
    #expect(got == word, "Cmd-V pasted into the page: '\(got)'")
  }
}

// MARK: quitting

@MainActor
@Suite("Every quit is the same safe stop", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct QuitGuiTests {
  final class World {
    var stops = 0
    var stopped = false
    var replies: [Bool] = []
    var clock = 5_000.0
    var tmux = false
    var active = true
  }

  func wire(_ w: World) {
    let q = QuitCoordinator.shared
    q.resetForTests()
    q.hooks = QuitCoordinator.Hooks(
      inputs: { QuitPlan.Inputs(hostKeepsAgent: w.tmux, sessionActive: w.active) },
      stop: { w.stops += 1 }, isStopped: { w.stopped }, reply: { w.replies.append($0) }, uptime: { w.clock }, limit: 15)
  }

  @Test func theDockAndSystemQuitHoldUntilTheAgentIsStopped() async throws {
    _ = NSApplication.shared
    let w = World()
    wire(w)
    defer { QuitCoordinator.shared.resetForTests() }
    let d = TalosAppDelegate()
    #expect(d.applicationShouldTerminate(NSApp) == .terminateLater, "an owned terminal is stopped first")
    #expect(d.applicationShouldTerminate(NSApp) == .terminateLater, "a second Quit joins the same stop")
    #expect(w.stops == 1, "the stop ran once")
    await pump(0.5)
    #expect(w.replies.isEmpty, "still stopping")
    w.stopped = true
    await pump(0.6)
    #expect(w.replies == [true], "released once, by a reply, not by calling terminate again")
    #expect(d.applicationShouldTerminate(NSApp) == .terminateNow, "and the quit that follows does not hold again")
    #expect(w.stops == 1)
  }

  @Test func neverHangsWhenTheAgentWillNotStop() async throws {
    _ = NSApplication.shared
    let w = World()
    wire(w)
    defer { QuitCoordinator.shared.resetForTests() }
    let d = TalosAppDelegate()
    #expect(d.applicationShouldTerminate(NSApp) == .terminateLater)
    w.clock += 14
    await pump(0.5)
    #expect(w.replies.isEmpty)
    w.clock += 2  // past 15 s on the monotonic clock
    await pump(0.5)
    #expect(w.replies == [true], "quit anyway")
  }

  @Test func tmuxLetsTheAgentRunAndNothingIsHeld() {
    _ = NSApplication.shared
    let w = World()
    w.tmux = true
    wire(w)
    defer { QuitCoordinator.shared.resetForTests() }
    #expect(TalosAppDelegate().applicationShouldTerminate(NSApp) == .terminateNow)
    #expect(w.stops == 0)
  }

  @Test func aCancelledLogoutDoesNotSkipTheSafeStopOfEveryLaterQuit() async throws {
    _ = NSApplication.shared
    let w = World()
    wire(w)
    defer { QuitCoordinator.shared.resetForTests() }
    let d = TalosAppDelegate()
    QuitCoordinator.shared.systemWillPowerOff()  // another app blocked the logout: Talos keeps running
    w.clock += QuitCoordinator.powerOffWindow + 1
    #expect(d.applicationShouldTerminate(NSApp) == .terminateLater, "a normal quit afterwards stops the agent safely again")
    w.stopped = true
    await pump(0.6)
    #expect(w.replies == [true] && w.stops == 1)
  }

  /// What `NSApp.terminate` asks the app's delegate. This one says "not now", so nothing quits the test process, and counts.
  final class RefusingDelegate: NSObject, NSApplicationDelegate {
    var asked = 0
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
      asked += 1
      return .terminateCancel
    }
  }

  /// Arms the app's own rescue helper (a fake app and an opener that does nothing) and swaps the app's delegate for a refusing
  /// one while `body` runs. Everything is put back after.
  func withRescueArmed(_ body: (RefusingDelegate) -> Void) {
    _ = NSApplication.shared
    let rescue = RelaunchGuard.shared
    let saved = (rescue.appPath, rescue.opener)
    rescue.appPath = "/Applications/Fake.app"
    rescue.opener = "/usr/bin/true"
    let old = NSApp.delegate
    let refusing = RefusingDelegate()
    NSApp.delegate = refusing
    rescue.arm()
    defer {
      rescue.disarm()
      (rescue.appPath, rescue.opener) = saved
      NSApp.delegate = old
    }
    body(refusing)
  }

  @Test func quitAndStopCancelsTheRescueAndReachesAppKitsTerminate() throws {
    let m = try scratchModel()
    defer {
      removeScratchConfig()
      QuitCoordinator.shared.resetForTests()
    }
    withRescueArmed { app in
      #expect(RelaunchGuard.shared.isArmed)
      m.stopThenQuit()
      #expect(app.asked == 1, "the menu bar's stop-and-quit ends in NSApp.terminate too")
      #expect(QuitCoordinator.shared.stopRequested, "with the stop forced, even with tmux")
      #expect(!RelaunchGuard.shared.isArmed)
    }
  }

  /// The delegate is where a quit from the Dock or Activity Monitor arrives; the sender decides if the owner asked.
  @Test func aQuitFromTheDockCancelsTheRescue() {
    let sender = "com.apple.dock"
    let w = World()
    w.stopped = true
    wire(w)
    defer { QuitCoordinator.shared.resetForTests() }
    withRescueArmed { _ in
      #expect(RelaunchGuard.shared.isArmed)
      let delegate = TalosAppDelegate()
      delegate.quitSender = { sender }
      _ = delegate.applicationShouldTerminate(NSApp)
      #expect(!RelaunchGuard.shared.isArmed, "the owner quit Talos from \(sender): no rescue brings it back")
    }
  }

}

// MARK: Import, Adopt, pre-setup, launch edit, with the real controller

@MainActor
@Suite("Mac settings: setup through the real controller", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct SetupGuiTests {
  func disk() -> DesktopConfig? { (try? ConfigFile.load(SupervisorController.configPath)) ?? nil }

  @Test func settingsChangedBeforeSetupSurviveAQuitAndNeverCreateTheFile() throws {
    let store = MemoryStore()
    let first = try scratchModel(store)
    defer { removeScratchConfig() }
    #expect(!first.configured)
    first.saveSetting { $0.autoRestart = false; $0.host = .direct; $0.notifyThread = "daily"; $0.agentDir = "/home/alex/held" }
    #expect(!FileManager.default.fileExists(atPath: SupervisorController.configPath), "a toggle must never create desktop.json")
    // a quit and a relaunch: a new controller over the same store
    let second = SupervisorController(store: store, socket: guiTestSocket)
    let c = second.supervisor.currentConfig()
    #expect(!second.configured)
    #expect(!c.autoRestart && c.host == .direct && c.notifyThread == "daily" && c.agentDir == "/home/alex/held")
    #expect(second.hostKind == .direct, "the held host choice is honoured at launch")
    #expect(!FileManager.default.fileExists(atPath: SupervisorController.configPath))
  }

  // #1627: the choice is about Main's terminal. Without a manager `workers.json` gets no heartbeat and the bridge says Talos isn't running
  @Test func theThreadsManagerIsMadeWithKeepWorkingOffToo() {
    for host in [DesktopConfig.Host.auto, .direct] {
      var cfg = DesktopConfig.defaults
      cfg.host = host
      let m = SupervisorController.makeWorkers(
        cfg: cfg, env: ["TALOS_APP_HOME": "/nonexistent-talos-home"], probe: LiveSystem(), mainPid: { 0 }, tmux: "/usr/bin/false", conf: "/dev/null")
      #expect(m != nil, "\(host)")
    }
  }

  @Test func importMergesWhatWasHeldAndSaysItSaved() throws {
    let store = MemoryStore()
    store.setString("ctrl+opt+shift+k", forKey: PreSetup.hotkeyKey)
    let m = try scratchModel(store)
    defer { removeScratchConfig() }
    m.saveSetting { $0.keepAwakeOnAC = true; $0.agentDir = "/home/alex/held" }
    #expect(m.importNote.isEmpty)
    #expect(m.importCommand("claude --dangerously-skip-permissions") == nil)
    #expect(m.importNote == SetupText.importSavedNotStarted, "U7: Import gives a success message")
    #expect(m.configured)
    let d = try #require(disk())
    #expect(d.keepAwakeOnAC && d.agentDir == "/home/alex/held", "held settings joined the file")
    #expect(d.hotkeys.compose == "ctrl+opt+shift+k", "a hotkey set before setup no longer reverts")
    #expect(d.args == MainChannelFlag.ensured(["--dangerously-skip-permissions"]))
    #expect(PreSetup.load(store) == nil, "and the held copy is gone")
  }

  @Test func heldValuesFromBeforeTheFileNeverOverwriteLiveSettingsOnALaterImport() throws {
    let store = MemoryStore()
    let m = try scratchModel(store)
    defer { removeScratchConfig() }
    #expect(m.importCommand("claude --one") == nil)
    // an older build left these behind (it never cleared the hotkey's), then the owner changed the settings for real
    m.saveSetting { $0.relayUrl = "https://new.example.com"; $0.hotkeys.compose = "cmd+shift+k" }
    store.setString("ctrl+opt+Space", forKey: PreSetup.hotkeyKey)
    var stale = DesktopConfig.defaults
    stale.relayUrl = "https://old.example.com"
    PreSetup.record(stale, in: store)
    store.setString("ctrl+opt+Space", forKey: PreSetup.hotkeyKey)
    #expect(m.importCommand("claude --two") == nil)
    let d = try #require(disk())
    #expect(d.args == MainChannelFlag.ensured(["--two"]))
    #expect(d.relayUrl == "https://new.example.com" && d.hotkeys.compose == "cmd+shift+k", "the live file wins over anything held")
  }

  @Test func aSetUpLaunchWiresTheCloneQuestionSoAnUnsafeFolderCanNeverBeAccepted() throws {
    let m = try scratchModel()
    let agent = try makeDefaultAgentFolder()  // else the relaunch finds a stale file and sets it aside
    defer { removeScratchConfig(); try? FileManager.default.removeItem(atPath: agent) }
    #expect(m.importCommand("claude --one") == nil)
    try stampLikeARelease()  // Import stamped "dev": a relaunch would set that file aside
    CloneConfirmCenter.shared.unsafe = { [] }  // what an unwired app has
    let again = SupervisorController(store: MemoryStore(), socket: guiTestSocket)  // a relaunch with desktop.json present
    #expect(again.configured)
    let unsafe = CloneConfirmCenter.shared.unsafe()
    #expect(!unsafe.isEmpty, "the folders no clone may live in are named: \(unsafe)")
    #expect(unsafe.contains(NSTemporaryDirectory()) && unsafe.contains("/tmp"))
    #expect(AllowUpdatesWatch.isRunning, "the watch for a clone nobody accepted runs")
    #expect(again.autoUpdaterStarted && again.clonePromptsWired)
    again.startAutoUpdater()  // idempotent
    #expect(again.autoUpdater != nil)
  }

  @Test func theUpdaterFollowsATalosHomeThatSetupChanged() throws {
    let m = try scratchModel()
    defer { removeScratchConfig() }
    let first = try #require(m.autoUpdater)
    let firstHome = try #require(m.autoUpdaterHome)
    let newHome = TmuxWorld.root + "/other-apphome-\(UUID().uuidString.prefix(6))"
    #expect(newHome != firstHome)
    // Import writes TALOS_APP_HOME into desktop.json's env: the Talos home is now somewhere else
    #expect(m.importCommand("TALOS_APP_HOME=\(newHome) claude --one") == nil)
    #expect(m.autoUpdaterHome == newHome, "the updater was rebuilt for the new home: \(m.autoUpdaterHome ?? "nil")")
    let now = try #require(m.autoUpdater)
    #expect(now !== first && now.options.talosHome == newHome)
    #expect(m.autoUpdaterStarted, "and its timer runs (setup finished)")
    m.followTalosHome()  // nothing moved since: the same updater stays
    #expect(m.autoUpdater === now)
    now.stop()
  }

  @Test func aFailedWriteIsReportedAndLosesNothing() throws {
    let store = MemoryStore()
    let m = try scratchModel(store)
    defer { removeScratchConfig() }
    m.saveSetting { $0.keepAwakeOnAC = true }
    let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    chmod(dir, 0o500)  // a folder he cannot write to
    let why = m.importCommand("claude --x")
    chmod(dir, 0o700)
    #expect(why == SetupText.importNotSaved(path: SupervisorController.configPath), "forced error: the owner sees it")
    #expect(!m.configured && m.importNote.isEmpty)
    #expect(PreSetup.load(store)?.keepAwakeOnAC == true, "the held values are still there to try again")
  }

  @Test func theLaunchBoxEditsInPlaceAndKeepsEnvAndTheConversation() throws {
    let m = try scratchModel()
    defer { removeScratchConfig() }
    #expect(m.editLaunchLine("claude --a") == .refused(SetupText.launchNeedsSetup), "before setup there is nothing to edit")
    #expect(m.importCommand("FOO=secret-value claude --first --resume 11111111-2222-4333-8444-555555555555") == nil)
    let before = try #require(disk())
    #expect(before.env["FOO"] == "secret-value" && before.session.id == "11111111-2222-4333-8444-555555555555")

    // the saved command always carries the Talos channel, whether or not the line in the box names it
    let saved = ["--first", "--second", "--dangerously-load-development-channels", "server:talos-app"]
    #expect(m.editLaunchLine("claude --first --second") == .updated(claudePath: "auto", args: saved))
    m.supervisor.drain()  // the save does not hold the main thread: the file has it once the supervisor's queue has run
    var d = try #require(disk())
    #expect(d.args == saved)
    #expect(d.env == before.env && d.session == before.session, "environment values and ids untouched")
    #expect(m.editLaunchLine("claude --first --second") == .unchanged)

    let bytes = try Data(contentsOf: URL(fileURLWithPath: SupervisorController.configPath))
    #expect(m.editLaunchLine("FOO=other claude --x") == .refused(LaunchEdit.envPointer), "points at Import")
    #expect(m.editLaunchLine("claude;") != .unchanged)
    #expect(try Data(contentsOf: URL(fileURLWithPath: SupervisorController.configPath)) == bytes, "a refusal changes nothing on disk")
    d = try #require(disk())
    #expect(d.args == saved)
    #expect(m.supervisor.currentConfig().launchFingerprint(resolvedClaude: "/x") != before.launchFingerprint(resolvedClaude: "/x"), "the next start is cold")
  }
}

// MARK: the screens

@MainActor
@Suite("Mac settings: screens", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct MacHomesScreensGuiTests {
  nonisolated(unsafe) static var keep: [NSWindow] = []

  func host<V: View>(_ v: V, size: NSSize, dark: Bool) -> (NSWindow, NSHostingView<AnyView>) {
    let name: NSAppearance.Name = dark ? .darkAqua : .aqua
    let h = NSHostingView(rootView: AnyView(v.frame(width: size.width, height: size.height)))
    let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.animationBehavior = .none
    Self.keep.append(w)  // never freed mid-test: AppKit may still be animating it
    w.appearance = NSAppearance(named: name)
    w.contentView = h
    h.appearance = NSAppearance(named: name)
    h.frame = NSRect(origin: .zero, size: size)
    h.layoutSubtreeIfNeeded()
    return (w, h)
  }

  func png(_ h: NSView) throws -> Data {
    let rep = try #require(h.bitmapImageRepForCachingDisplay(in: h.bounds))
    h.cacheDisplay(in: h.bounds, to: rep)
    return try #require(rep.representation(using: .png, properties: [:]))
  }

  /// What is typed and not saved stays when the page hides the Mac's part or goes to another tab, and hiding saves nothing.
  @Test func unsavedTextSurvivesATabChange() async throws {
    let m = try scratchModel()
    defer { removeScratchConfig() }
    let (_, h) = host(SettingsView(model: m, part: .setup), size: NSSize(width: 504, height: 600), dark: true)
    await pump(0.2)
    m.typed.drafts.relay = "https://relay.example.com/typed"
    for part in [MacSettingsSection.accounts, .setup] {
      h.rootView = AnyView(SettingsView(model: m, part: part).id(part))
      await pump(0.2)
    }
    #expect(m.typed.drafts.relay == "https://relay.example.com/typed" && m.configNow.relayUrl == DesktopConfig.defaults.relayUrl)
  }

  /// Every tab draws (a tab that traps takes the run down), and the window follows the Mac's light or dark look (#1748).
  @Test func everyTabRendersAndTheWindowFollowsTheMacsTheme() async throws {
    _ = NSApplication.shared
    let m = try scratchModel()
    defer { removeScratchConfig() }
    let first = try #require(SettingsNavigator.Tab.allCases.first)
    for (dark, tab) in SettingsNavigator.Tab.allCases.map({ (false, $0) }) + [(true, first)] {
      SettingsNavigator.shared.selected = tab
      let (_, h) = host(SettingsView(model: m), size: NSSize(width: 900, height: 700), dark: dark)
      await pump(0.4)
      h.layoutSubtreeIfNeeded()
      let data = try png(h)
      #expect(data.count > 4_000, "\(tab) \(dark ? "dark" : "light") is not blank")
      // the sidebar's own ground, near the left edge
      let rep = try #require(NSBitmapImageRep(data: data))
      let ground = try #require(rep.colorAt(x: 6, y: rep.pixelsHigh / 2)?.usingColorSpace(.sRGB))
      #expect((ground.brightnessComponent < 0.3) == dark, "\(tab) \(dark ? "dark" : "light") ground")
    }
  }
}
