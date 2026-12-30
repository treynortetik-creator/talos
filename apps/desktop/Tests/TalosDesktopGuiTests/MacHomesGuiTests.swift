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

@MainActor
private func removeScratchConfig() {
  let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
  chmod(dir, 0o700)
  try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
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

  @Test func neverHangsWhenTheAgentWillNotStop() async throws {
    _ = NSApplication.shared
    let w = World()
    wire(w)
    defer { QuitCoordinator.shared.resetForTests() }
    let d = TalosAppDelegate()
    #expect(d.applicationShouldTerminate(NSApp) == .terminateLater)
    w.clock += 14
    await pump(0.3)  // one poll is 0.2 s
    #expect(w.replies.isEmpty)
    w.clock += 2  // past 15 s on the monotonic clock
    _ = await pumpUntil(5) { !w.replies.isEmpty }
    #expect(w.replies == [true], "quit anyway")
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
    _ = await pumpUntil(5) { !w.replies.isEmpty }
    #expect(w.replies == [true] && w.stops == 1)
  }
}

// MARK: Import, Adopt, pre-setup, launch edit, with the real controller

@MainActor
@Suite("Mac settings: setup through the real controller", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct SetupGuiTests {
  func disk() -> DesktopConfig? { (try? ConfigFile.load(SupervisorController.configPath)) ?? nil }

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
    let d = try #require(disk())
    #expect(d.args == saved)
    #expect(d.env == before.env && d.session == before.session, "environment values and ids untouched")

    let bytes = try Data(contentsOf: URL(fileURLWithPath: SupervisorController.configPath))
    #expect(m.editLaunchLine("FOO=other claude --x") == .refused(LaunchEdit.envPointer), "points at Import")
    #expect(m.editLaunchLine("claude;") != .unchanged)
    #expect(try Data(contentsOf: URL(fileURLWithPath: SupervisorController.configPath)) == bytes, "a refusal changes nothing on disk")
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
}
