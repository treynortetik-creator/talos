import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1419: Restart your agent on the SDK runtime kicks the background helper, through the helper host's `run` (the scratch world's fake,
/// replaced here by a recorder): never the real launchctl, never the owner's live com.talos.supervise.
@Suite("Restart your agent on the SDK", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct SdkRestartGuiTests {
  final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [[String]] = []
    func add(_ a: [String]) { lock.withLock { all.append(a) } }
    var list: [[String]] { lock.withLock { all } }
  }

  func model(sdk: Bool = true, live: String? = nil, status: Int32 = 0, calls: Calls) throws -> SupervisorController {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    let m = SupervisorController(store: MemoryStore(), socket: guiTestSocket)
    if sdk {
      try FileManager.default.createDirectory(atPath: (SupervisorController.configPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try Data(#"{"v":1,"main":{"runtime":"sdk"}}"#.utf8).write(to: URL(fileURLWithPath: SupervisorController.configPath))
    }
    let path = m.workersHome + "/" + MainSdkLive.file
    try? FileManager.default.removeItem(atPath: path)  // the scratch home outlives a test: no earlier test's file
    m.confirmSdkRestart = { _, _ in false }  // never the real modal alert
    if let live {
      try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try Data(live.utf8).write(to: URL(fileURLWithPath: path))
    }
    SuperviseAgentHost.shared.run = { argv, _, _ in
      calls.add(argv)
      return RunResult(status: status, stdout: Data(), stderr: Data(), timedOut: false)
    }
    m.sdkBackWait = 0.1
    return m
  }

  func liveJSON(busy: Bool) -> String {
    #"{"pid":\#(getpid()),"at":\#(Int64(Date().timeIntervalSince1970 * 1000)),"session":"s","epoch":"e","busy":\#(busy)}"#
  }

  func waitForNotice(_ m: SupervisorController, _ text: String) async -> Bool {
    for _ in 0..<80 {
      if m.notice == text { return true }
      try? await Task.sleep(nanoseconds: 100_000_000)
    }
    return false
  }

  @Test func restartKicksTheHelperThroughTheStubAndSaysWhenMainDoesNotComeBack() async throws {
    let calls = Calls()
    let m = try model(live: liveJSON(busy: false), calls: calls)
    #expect(m.sdkMainRunningNow)
    m.restart()
    // the same process answers afterwards (the stub never restarts anything): the owner is told it did not come back
    #expect(await waitForNotice(m, SupervisorNotice.sdkRestartNotBack))
    #expect(calls.list == [["/bin/launchctl", "kickstart", "-k", "gui/\(getuid())/com.talos.supervise"]])
  }

  @Test func askMeOnWelcomeIsKeptSavedAndGivenToARunningMainAndACustomSettingSurvivesClickingThrough() async throws {
    let calls = Calls(), h = TmuxWorld.root + "/welcome-\(UUID().uuidString)"
    let m = try model(live: liveJSON(busy: false), calls: calls)
    defer { try? FileManager.default.removeItem(atPath: SupervisorController.configPath) }
    m.beginSession = { _ in false }
    var d = OnboardingCoordinator.Deps(pairing: FakePairing())
    OnboardingLive.wirePermissionMode(&d, userHome: h, model: m) { _ in }
    OnboardingMarker.set(home: h)
    d.choosePermissionMode(.ask)
    #expect(d.savedPermissionMode() == .ask && calls.list.isEmpty, "a quit before the folder is ready keeps it")
    try Data("?".utf8).write(to: URL(fileURLWithPath: OnboardingMarker.permissionModePath(home: h)))
    #expect(d.savedPermissionMode() == .ask, "not readable: the strictest")
    #expect(m.importCommand("claude --permission-mode=auto") == nil && d.savedPermissionMode() == .auto)
    d.choosePermissionMode(.ask)
    #expect(await pumpUntil(5) { calls.list.contains { $0.contains("kickstart") } }, "the running Main is restarted")
    #expect(PermissionModeSetting.read(try #require(try ConfigFile.load(SupervisorController.configPath)).args) == .mode(.ask))
    m.edit { $0.args = ["--permission-mode=plan"] }
    d.choosePermissionMode(d.savedPermissionMode() ?? .auto)
    #expect(m.configNow.args == ["--permission-mode=plan"])
  }

  @Test func theModeARunningMainWorksInIsSeenAndTheOwnersChoiceEndsTheOneFromTheChat() async throws {
    let calls = Calls(), m = try model(live: liveJSON(busy: true), calls: calls)
    m.beginSession = { _ in false }
    #expect(m.importCommand("claude --permission-mode=auto") == nil)
    #expect(m.agentIsUp && m.permissionModeFollowUp == .askFirst, "busy: the person is asked before a restart")
    let mode = { (flag: String) in MainSdkLive.mode(talosHome: m.workersHome, args: { _ in ["claude", "--permission-mode=\(flag)"] }) }
    #expect(mode("auto") == .init(mode: .auto, fromChat: false), "saved or not, the process says what runs")
    let chat = m.workersHome + "/sdk-host-requests/.main-permission-state", record = m.workersHome + "/workers/_main/live.json"
    defer { for f in [chat, record, SupervisorController.configPath] { try? FileManager.default.removeItem(atPath: f) } }
    for (f, text) in [(chat, #"{"session":"s","mode":"default"}"#), (record, #"{"child":\#(getpid()),"reportedMode":"default"}"#)] {
      try FileManager.default.createDirectory(atPath: (f as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try Data(text.utf8).write(to: URL(fileURLWithPath: f))
    }
    #expect(mode("auto") == .init(mode: .ask, fromChat: true) && mode("default") == .init(mode: .ask, fromChat: true), "also once a restart gave it the flag")
    m.setPermissionMode(.ask, restart: true, asked: true)
    #expect(await pumpUntil(5) { calls.list.contains { $0.contains("kickstart") } }, "asked once, not twice")
    #expect(!FileManager.default.fileExists(atPath: chat))
  }

  @Test func aBusyMainAsksFirstAndANoKicksNothing() throws {
    let calls = Calls()
    let m = try model(live: liveJSON(busy: true), calls: calls)
    var asked: [String] = []
    m.confirmSdkRestart = { title, _ in asked.append(title); return false }
    m.restart()
    #expect(asked == [RestartAgentMenu.busyTitle])
    #expect(calls.list.isEmpty)
  }

}
