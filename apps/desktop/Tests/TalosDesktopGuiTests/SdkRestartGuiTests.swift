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
    #"{"pid":\#(getpid()),"at":\#(Int64(Date().timeIntervalSince1970 * 1000)),"epoch":"e","busy":\#(busy)}"#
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

  /// #1814 R1-4: with the SDK given up and Main back on its pane (the config still says sdk), Restart must take the pane's branch, not the
  /// helper kickstart. `restart()` picks the branch by `mainOnSdkNow`, so that is what is pinned.
  @Test func whileFallenBackToThePaneMainIsNotOnTheSdkForRestart() throws {
    let calls = Calls()
    let m = try model(calls: calls)
    #expect(m.mainOnSdkNow, "control: the config says sdk and nothing fell back")
    let run = m.workersHome + "/run"
    try FileManager.default.createDirectory(atPath: run, withIntermediateDirectories: true)
    try Data("1".utf8).write(to: URL(fileURLWithPath: run + "/talos-main-sdk-fellback"))
    m.supervisor.q.sync {
      m.supervisor.readMainRuntime()
      m.supervisor.publish()
    }
    #expect(m.supervisor.status.mainFellBack)
    #expect(!m.mainOnSdkNow, "Restart acts on the pane that runs")
    try? FileManager.default.removeItem(atPath: run + "/talos-main-sdk-fellback")
  }

  /// No wait: the old words are gone as soon as the new restart begins, and stay when the owner answers no.
  @Test func aNewRestartClearsWhatTheLastOneSaid() throws {
    for old in [SupervisorNotice.sdkRestartFailed, SupervisorNotice.sdkRestartNotBack] {
      let calls = Calls()
      let m = try model(live: liveJSON(busy: false), calls: calls)
      m.notice = old
      m.restart()
      #expect(m.notice == "", Comment(rawValue: old))
      let busy = try model(live: liveJSON(busy: true), calls: calls)
      busy.notice = old
      busy.restart()
      #expect(busy.notice == old, "nothing restarted")
    }
  }

  @Test func aFailedKickstartIsSaid() async throws {
    let calls = Calls()
    let m = try model(live: liveJSON(busy: false), status: 113, calls: calls)
    m.restart()
    #expect(await waitForNotice(m, SupervisorNotice.sdkRestartFailed))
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

  @Test func aStoppedMainHasNothingToRestart() throws {
    let calls = Calls()
    let m = try model(live: nil, calls: calls)
    #expect(!m.sdkMainRunningNow)
    m.restart()
    #expect(m.notice == SupervisorNotice.sdkRestartNothing)
    #expect(calls.list.isEmpty)
  }
}
