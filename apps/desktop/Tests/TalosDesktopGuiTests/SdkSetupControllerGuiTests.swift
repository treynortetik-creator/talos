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

  @Test func aClaimWithoutAnEpochDoesNotFinishSetupNorAskForTheHello() async throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    try w.hostClaimsTheLaunch()
    let why = await OnboardingLive.startTalos(model: w.model, needsServer: false, bound: 2, interval: 0.1)
    #expect(why == OnboardingCopy.startSlow, "a claim is not Main up: \(why ?? "nil")")
    #expect(!w.model.supervisor.status.sdkMainUp)
    #expect(!FileManager.default.fileExists(atPath: FirstHello.requestPath(talosHome: w.model.workersHome)), "no hello was asked for")
    HelloDelivery.save(.init(phoneConnected: false), home: w.scratchHome)
    HelloDeliveryTimer.shared.start(model: w.model, home: w.scratchHome, every: 0.1)
    for _ in 0..<15 { w.model.refreshNow(); try await Task.sleep(nanoseconds: 100_000_000) }
    #expect(!FileManager.default.fileExists(atPath: FirstHello.requestPath(talosHome: w.model.workersHome)), "the timer waits for the running form")
    HelloDelivery.clear(home: w.scratchHome)
  }

  @Test func aClaimThatIsWithdrawnAfterAFailedStartDoesNotReportSuccess() async throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    try w.hostClaimsTheLaunch()
    let gone = Task {
      try await Task.sleep(nanoseconds: 500_000_000)
      try? FileManager.default.removeItem(atPath: w.model.workersHome + "/run/main-sdk-live")  // the start failed: the bridge removes the file
    }
    let why = await OnboardingLive.startTalos(model: w.model, needsServer: false, bound: 2, interval: 0.1)
    gone.cancel()
    #expect(why != nil, "a failed start is not a started Talos")
    #expect(!w.model.supervisor.status.sdkMainUp)
  }

  @Test func aNewInstallOnTheSdkWhoseHostNeverComesUpGetsAReasonNotAHang() async throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    let why = await OnboardingLive.startTalos(model: w.model, needsServer: false, bound: 2, interval: 0.1)
    #expect(why == OnboardingCopy.startSlow, "said at the bound, in the owner's words: \(why ?? "nil")")
  }

  // MARK: fix 2: the welcome message

  @Test func onTheSdkTheHelloIsAskedForOnceMainIsUp() async throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    #expect(w.model.start(), "a start on the SDK is accepted: \(w.model.notice)")
    try w.hostSaysMainIsUp()
    HelloDelivery.save(.init(phoneConnected: false), home: w.scratchHome)
    HelloDeliveryTimer.shared.start(model: w.model, home: w.scratchHome, every: 0.1)
    let request = FirstHello.requestPath(talosHome: w.model.workersHome)
    var asked = false
    for _ in 0..<150 where !asked {
      w.model.refreshNow()
      asked = FileManager.default.fileExists(atPath: request)
      if !asked { try await Task.sleep(nanoseconds: 100_000_000) }
    }
    #expect(asked, "no hello was asked for on the SDK: status \(w.model.status.mainRuntime as Any) up \(w.model.status.sdkMainUp)")
    try? FileManager.default.removeItem(atPath: request)  // the bridge took it: the timer's next look clears the note and its task ends
    for _ in 0..<50 where HelloDelivery.read(home: w.scratchHome) != nil { try await Task.sleep(nanoseconds: 100_000_000) }
    #expect(HelloDelivery.read(home: w.scratchHome) == nil, "the timer ended its work")
  }

  // MARK: fix 3: tmux is not a prerequisite

  @Test func onTheSdkAChangedTmuxDoesNotRefuseStartAndTheTerminalRuntimeStillDoes() throws {
    let w = try World()
    defer { w.close() }
    try w.finishSetup()
    w.model.tmuxUsable = w.model.hostKind != .tmux  // tmux appeared (or went) since launch: the saved host now means the other one
    #expect(w.model.configNow.host == .auto)
    #expect(w.model.prepareToStart(), "SDK: nothing runs in a host, so no refusal: \(w.model.notice)")
    // the same controller on the terminal runtime keeps today's refusal
    w.model.notice = ""
    try Data(#"{"main":{"runtime":"cli"}}"#.utf8).write(to: URL(fileURLWithPath: SupervisorController.configPath))
    #expect(!w.model.prepareToStart(), "cli: the refusal stays")
    #expect(w.model.notice.contains("quit and reopen Talos"))
  }
}
