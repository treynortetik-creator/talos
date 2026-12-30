import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop
@testable import TalosSupervisor

// #303: setup on a new install whose Main runs on the SDK, through the real controller on a scratch HOME. No pane ever exists there: the
// supervisor's phase stays idle, so "started", the hello and the start refusal must not hang on a pane. Runs only with TALOS_GUI_TESTS=1.
// The real `beginSession` is kept (it is the thing under test); on the SDK it launches nothing, and a test that turned the runtime to cli
// would use the spy.

@MainActor
@Suite("Mac: setup on the SDK, through the controller", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct SdkSetupControllerGuiTests {
  @MainActor private final class World {
    let model: SupervisorController
    let scratchHome: String

    init() throws {
      cannotTakeTheKeyboard()
      _ = TmuxWorld.root
      TmuxWorld.hookBundle()
      try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
      try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
      // the real beginSession also sends the helper's start word (#1432): through recorders, never the real talos-app or the live helper
      SuperviseAgentHost.shared.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
      SuperviseAgentHost.shared.run = { _, _, _ in RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false) }
      let home = SupervisorController.talosHome(cfg: .defaults, env: ProcessInfo.processInfo.environment)
      try? FileManager.default.removeItem(atPath: home + "/supervisor.json")
      scratchHome = TmuxWorld.root + "/sdk-setup-\(UUID().uuidString.prefix(8))"
      try FileManager.default.createDirectory(atPath: scratchHome, withIntermediateDirectories: true)
      model = SupervisorController(store: MemoryStore(), socket: guiTestSocket, newInstall: true)
    }

    /// The new install's setup: the first save of desktop.json writes the SDK switch (#301). Nothing is started.
    func finishSetup() throws {
      let spy = model.beginSession
      model.beginSession = { _ in false }
      defer { model.beginSession = spy }
      #expect(model.importCommand("claude --one") == nil)
      #expect(MainRuntimeChoice.read(desktop: FileManager.default.contents(atPath: SupervisorController.configPath), bridgeConfig: nil).runtime == .sdk)
    }

    /// What the bridge's SDK host writes while its Main runs (`MainSdkLive`), under this controller's Talos home.
    func hostSaysMainIsUp() throws {
      let dir = model.workersHome + "/run"
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      let at = Int64(Date().timeIntervalSince1970 * 1000)
      try Data(#"{"pid":\#(getpid()),"at":\#(at),"session":"s-1","epoch":"e-1","busy":false}"#.utf8).write(to: URL(fileURLWithPath: dir + "/main-sdk-live"))
    }

    /// The bridge's claim for a Mac launch: its own live pid and a fresh stamp, no epoch (the child has not passed init yet).
    func hostClaimsTheLaunch() throws {
      let dir = model.workersHome + "/run"
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      let at = Int64(Date().timeIntervalSince1970 * 1000)
      try Data(#"{"pid":\#(getpid()),"at":\#(at)}"#.utf8).write(to: URL(fileURLWithPath: dir + "/main-sdk-live"))
    }

    func close() {
      try? FileManager.default.removeItem(atPath: model.workersHome + "/run/main-sdk-live")
      model.workers?.detach()
      let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
      chmod(dir, 0o700)
      try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
      try? FileManager.default.removeItem(atPath: model.workersHome + "/supervisor.json")
      try? FileManager.default.removeItem(atPath: scratchHome)
    }
  }

  // MARK: fix 1: setup finishes

  @Test func aNewInstallOnTheSdkFinishesStartingOnceTheHostSaysMainIsUp() async throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    try w.hostSaysMainIsUp()
    let why = await OnboardingLive.startTalos(model: w.model, needsServer: false, bound: 15, interval: 0.1)
    #expect(why == nil, "setup must not wait for a pane that never exists: \(why ?? "")")
    #expect(w.model.supervisor.status.mainRuntime == .sdk && w.model.supervisor.status.sdkMainUp)
    #expect(w.model.supervisor.status.childPid == nil, "nothing of ours was launched")
  }

  @Test func aClaimThatIsWithdrawnAfterAFailedStartDoesNotReportSuccess() async throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    try w.hostClaimsTheLaunch()
    let gone = Task {
      try await Task.sleep(nanoseconds: 300_000_000)  // timing-ok: the scene: the start fails a moment after the launch was claimed
      try? FileManager.default.removeItem(atPath: w.model.workersHome + "/run/main-sdk-live")  // the start failed: the bridge removes the file
    }
    let why = await OnboardingLive.startTalos(model: w.model, needsServer: false, bound: 0.6, interval: 0.1)
    gone.cancel()
    #expect(why != nil, "a failed start is not a started Talos")
    #expect(!w.model.supervisor.status.sdkMainUp)
  }
}
