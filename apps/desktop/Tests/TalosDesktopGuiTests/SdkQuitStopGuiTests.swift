import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1467: "Quit Talos and stop your agent" on the SDK runtime stops SDK Main through the background helper (the owner's `stop` word,
/// the same one `talos-app supervise stop` writes), and the quit is held until Main is gone. The helper host's `resolve` and `run` are
/// recorders: never the real talos-app, never the owner's live com.talos.supervise.
@Suite("Quit and stop on the SDK", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct SdkQuitStopGuiTests {
  final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [[String]] = []
    func add(_ a: [String]) { lock.withLock { all.append(a) } }
    var list: [[String]] { lock.withLock { all } }
  }

  static let stopCall = ["/home/alex/bin/talos-app", "supervise", "stop", "--quit"]

  func model(sdk: Bool, live: String?, calls: Calls, status: Int32 = 0) throws -> SupervisorController {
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
    try? FileManager.default.removeItem(atPath: path)
    if let live {
      try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try Data(live.utf8).write(to: URL(fileURLWithPath: path))
    }
    SuperviseAgentHost.shared.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
    SuperviseAgentHost.shared.run = { argv, _, _ in
      calls.add(argv)
      return RunResult(status: status, stdout: Data(), stderr: Data(), timedOut: false)
    }
    return m
  }

  func liveJSON() -> String {
    #"{"pid":\#(getpid()),"at":\#(Int64(Date().timeIntervalSince1970 * 1000)),"epoch":"e","busy":false}"#
  }

  func waitFor(_ what: () -> Bool) async -> Bool {
    for _ in 0..<80 {
      if what() { return true }
      try? await Task.sleep(nanoseconds: 50_000_000)
    }
    return what()
  }

  @Test func theQuitsStopGoesToTheHelperAndTheQuitWaitsUntilMainIsGone() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: liveJSON(), calls: calls)
    defer { QuitCoordinator.shared.resetForTests() }
    m.installQuitHooks()
    QuitCoordinator.shared.stopRequested = true  // the owner's "Quit and stop"
    let hooks = try #require(QuitCoordinator.shared.hooks)
    hooks.stop()
    #expect(await waitFor { calls.list.contains(Self.stopCall) }, "the helper was never told to stop: \(calls.list)")
    #expect(!calls.list.contains { $0.first == "/bin/launchctl" }, "a launchctl kill is a restart: the helper would bring Main back")
    // Main's host still names a live process: the quit is not done
    #expect(!hooks.isStopped())
    try? FileManager.default.removeItem(atPath: m.workersHome + "/" + MainSdkLive.file)
    #expect(await waitFor { hooks.isStopped() })
  }

  /// #1865: a fake host that stops in 1 s ends the quit in about 1 s, not at the 15 s limit.
  @Test func theQuitEndsWhenTheHostIsGoneEvenIfTheTicksCopyStillSaysUp() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: liveJSON(), calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    m.installQuitHooks()
    m.status.sdkMainUp = true  // the tick has not looked since the host went away
    var replies: [Bool] = []
    QuitCoordinator.shared.hooks?.reply = { replies.append($0) }
    QuitCoordinator.shared.stopRequested = true
    #expect(QuitCoordinator.shared.shouldTerminate() == .terminateLater)
    let began = Date()
    let live = m.workersHome + "/" + MainSdkLive.file
    // timing-ok: the fake host's stop takes 1 s, which is the scenario
    Task.detached { try? await Task.sleep(nanoseconds: 1_000_000_000); try? FileManager.default.removeItem(atPath: live) }
    for _ in 0..<100 where replies.isEmpty { try? await Task.sleep(nanoseconds: 100_000_000) }
    let took = Date().timeIntervalSince(began)
    #expect(replies == [true], "the quit never ended: \(replies)")
    #expect(took < 10, "the quit waited \(took) s for a host that was gone after 1 s")
  }

  /// #1865: the wait reads the host's own file at the moment of asking, not the model's copy of the supervisor's status (a stale copy must
  /// not hold a quit). The copy itself froze because its timers ran in the default run-loop mode only; see the modal-loop tests below.
  @Test func theWaitReadsTheHostsFileNotTheTicksCopy() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: liveJSON(), calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    m.installQuitHooks()
    QuitCoordinator.shared.stopRequested = true
    let hooks = try #require(QuitCoordinator.shared.hooks)
    hooks.stop()
    #expect(await waitFor { SuperviseAgentHost.shared.sdkStopAsked })
    try? FileManager.default.removeItem(atPath: m.workersHome + "/" + MainSdkLive.file)  // the host is gone ...
    m.status.sdkMainUp = true  // ... and the tick's copy has not heard (no tick can run between these lines: all on the main actor)
    #expect(hooks.isStopped(), "the quit waits on a stale copy of the host's state")
  }

  /// #1865: one state while the quit waits. The menu said "Agent: running" (the app's phase stays idle on the SDK) beside "You stopped your
  /// agent." (the phase after the app's own stop) with Start and Restart both offered.
  @Test func theQuitsWaitIsOneStoppingStateInEveryPhase() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: liveJSON(), calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    m.installQuitHooks()
    #expect(!SuperviseAgentHost.shared.quitStopping)
    QuitCoordinator.shared.stopRequested = true
    try #require(QuitCoordinator.shared.hooks).stop()
    #expect(SuperviseAgentHost.shared.quitStopping, "the quit's stop did not mark the menu as stopping")
    for phase in [Supervisor.Phase.idle, .running, .stopped(.user)] {
      let session = StatusCoordinator.session(phase: phase, onSdk: true, activity: nil, helperStopped: false, quitStopping: true)
      #expect(session == .stopping, "\(phase) read as \(session)")
    }
    let summary = HealthModel.summarize(.init(session: .stopping))
    #expect(summary.lines.first == MacWords.agentLine("stopping"))
    #expect(summary.headline.text == "Stopping\u{2026}")
    // without the quit the same idle phase still reads as running on the SDK
    #expect(StatusCoordinator.session(phase: .idle, onSdk: true, activity: nil, helperStopped: false) == .running(activity: nil))
  }

  @Test func aPlainQuitDoesNotMarkTheMenuAsStopping() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    m.installQuitHooks()
    try #require(QuitCoordinator.shared.hooks).stop()
    #expect(!SuperviseAgentHost.shared.quitStopping)
  }

  /// Runs the main loop the way AppKit does while a quit is held (`.terminateLater`): in the modal-panel mode, not the default one.
  /// A test process has no NSApplication, so the modal mode is not yet one of the common modes (AppKit adds it at launch): join it first, or a
  /// `.common` timer (and the main-actor hop it makes) is deaf here exactly as a default-mode one would be (#1865).
  func runModal(_ seconds: Double) {
    HeldQuitTimersTests.joinCommonModes()
    let until = Date().addingTimeInterval(seconds)
    while Date() < until { RunLoop.main.run(mode: .modalPanel, before: min(until, Date().addingTimeInterval(0.1))) }
  }

  /// #1865, the root: the once-a-second refresh that copies the supervisor's status into the model (the menu and the quit read the copy) was a
  /// default-mode timer, so it froze for the whole hold of a quit and the quit waited out its limit. It counts its runs through `threadFacts`.
  @Test func theStatusRefreshKeepsRunningWhileAQuitIsHeld() async throws {
    let m = try model(sdk: true, live: liveJSON(), calls: Calls())
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    var refreshes = 0
    m.threadFacts = { _ in refreshes += 1; return ([:], []) }
    runModal(3.2)  // timing-ok: the refresh period is 1 s; the behaviour under test is that it runs in this mode
    #expect(refreshes >= 2, "the refresh ran \(refreshes) times in the modal-panel loop")
  }

  /// The same for a quit end to end: held with the host's file standing, the modal loop alone (no other help) carries it to the reply once
  /// the host is gone.
  @Test func aHeldQuitEndsInTheModalLoopOnceTheHostIsGone() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: liveJSON(), calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    m.installQuitHooks()
    var replies: [Bool] = []
    QuitCoordinator.shared.hooks?.reply = { replies.append($0) }
    QuitCoordinator.shared.stopRequested = true
    #expect(QuitCoordinator.shared.shouldTerminate() == .terminateLater)
    runModal(1.0)  // timing-ok: the host's stop takes 1 s in this scenario
    #expect(replies.isEmpty, "the quit ended with the host still up")
    try? FileManager.default.removeItem(atPath: m.workersHome + "/" + MainSdkLive.file)
    let began = Date()
    while replies.isEmpty, Date().timeIntervalSince(began) < 8 { runModal(0.2) }
    #expect(replies == [true], "the held quit never ended in the modal loop")
    #expect(Date().timeIntervalSince(began) < 8)
  }

  @Test func aTmuxMainIsNotAskedOfTheHelper() async throws {
    let calls = Calls()
    let m = try model(sdk: false, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests() }
    m.installQuitHooks()
    QuitCoordinator.shared.stopRequested = true  // the owner's "Quit and stop"
    let hooks = try #require(QuitCoordinator.shared.hooks)
    hooks.stop()
    try? await Task.sleep(nanoseconds: 300_000_000)
    #expect(calls.list.isEmpty)
  }

  /// #1555: a plain quit on the app's own terminal (its pane runs Main, the runtime has just gone back to the SDK) stops the app's pane
  /// only. A helper Stop here stood as the owner's and kept SDK Main off after the app came back.
  @Test func aPlainQuitNeverStopsSdkMainThroughTheHelper() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests() }
    m.installQuitHooks()
    let hooks = try #require(QuitCoordinator.shared.hooks)
    hooks.stop()
    try? await Task.sleep(nanoseconds: 300_000_000)  // timing-ok: a window in which no call may come
    #expect(!calls.list.contains(Self.stopCall), "a plain quit told the helper to stop: \(calls.list)")
  }

  @Test func aHelperThatCannotBeAskedDoesNotHoldTheQuit() async throws {
    let calls = Calls()
    let m = try model(sdk: true, live: liveJSON(), calls: calls, status: 1)
    defer { QuitCoordinator.shared.resetForTests() }
    m.installQuitHooks()
    QuitCoordinator.shared.stopRequested = true  // the owner's "Quit and stop"
    let hooks = try #require(QuitCoordinator.shared.hooks)
    hooks.stop()
    #expect(await waitFor { calls.list.contains(Self.stopCall) })
    #expect(await waitFor { hooks.isStopped() }, "a failed ask must not hold the quit until the limit")
  }

  // MARK: #1655 quit, reopen, start

  static let startCall = ["/home/alex/bin/talos-app", "supervise", "start"]
  nonisolated static let quitMarker = "2026-12-15T01:11:00.000Z\nstopped-by: owner-quit\n"

  /// The helper as it behaves: a taken `stop --quit` writes the owner-quit marker; a start (run as the owner, under a pty) is recorded and,
  /// when `lifts`, removes the marker.
  func helper(_ m: SupervisorController, calls: Calls, ptyStarts: Calls, lifts: Bool = true) {
    let marker = m.workersHome + "/" + SdkMainStop.stopMarkerFile
    try? FileManager.default.removeItem(atPath: marker)
    let plain: SuperviseAgentRunner.Run = { argv, _, _ in
      calls.add(argv)
      if argv.last == "--quit" { try? Data(Self.quitMarker.utf8).write(to: URL(fileURLWithPath: marker)) }
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    SuperviseAgentHost.shared.run = plain
    SuperviseAgentHost.shared.ownerRun = { argv, env, t in
      ptyStarts.add(argv)
      if lifts { try? FileManager.default.removeItem(atPath: marker) }
      return plain(argv, env, t)
    }
  }

  func quitAndStop(_ m: SupervisorController, calls: Calls) async throws {
    m.installQuitHooks()
    QuitCoordinator.shared.stopRequested = true
    try #require(QuitCoordinator.shared.hooks).stop()
    #expect(await waitFor { calls.list.contains(Self.stopCall) })
    #expect(await waitFor { SuperviseAgentHost.shared.sdkStopAsked })
  }

  @Test func afterQuitAndStopTheNextOpenStartsSdkMainAsTheOwner() async throws {
    let calls = Calls(), pty = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    helper(m, calls: calls, ptyStarts: pty)
    try await quitAndStop(m, calls: calls)
    // the app opens again with the quit's marker standing: it asks for the start as the owner (under a pty, which lifts the owner's Stop)
    await m.startSdkMainAfterQuitStop(relaunch: false, poll: 0.01, wait: 1)
    #expect(pty.list.filter { $0 == Self.startCall }.count == 1, "reopen did not start SDK Main once: \(calls.list)")
    // the marker is gone: a second open asks nothing more
    await m.startSdkMainAfterQuitStop(relaunch: false, poll: 0.01, wait: 1)
    #expect(pty.list.count == 1)
  }

  @Test func aStartTheHelperDidNotTakeIsSentAgainAndTheMarkerIsTheMemory() async throws {
    let calls = Calls(), pty = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    helper(m, calls: calls, ptyStarts: pty, lifts: false)  // a helper reloading: the request is dropped and the marker stands
    try await quitAndStop(m, calls: calls)
    await m.startSdkMainAfterQuitStop(relaunch: false, tries: 3, poll: 0.01, wait: 0.05)
    #expect(pty.list.count == 3, "a start that left the marker standing was not sent again: \(pty.list.count)")
  }

  /// Peak of runs going at once, for the sequential-tries test.
  final class Overlap: @unchecked Sendable {
    private let lock = NSLock()
    private var now = 0, peak = 0
    func enter() { lock.withLock { now += 1; peak = max(peak, now) } }
    func leave() { lock.withLock { now -= 1 } }
    var maxSeen: Int { lock.withLock { peak } }
  }

  @Test func theLiftsTriesNeverOverlapASendStillRunning() async throws {
    let calls = Calls(), pty = Calls(), overlap = Overlap()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    helper(m, calls: calls, ptyStarts: pty, lifts: false)
    let plain = SuperviseAgentHost.shared.ownerRun
    SuperviseAgentHost.shared.ownerRun = { argv, env, t in
      overlap.enter()
      defer { overlap.leave() }
      Thread.sleep(forTimeInterval: 0.3)  // timing-ok: a start that takes longer than the lift's wait
      return plain(argv, env, t)
    }
    try await quitAndStop(m, calls: calls)
    await m.startSdkMainAfterQuitStop(relaunch: false, tries: 3, poll: 0.01, wait: 0.05)
    #expect(pty.list.count == 3)
    #expect(overlap.maxSeen == 1, "a try began while the earlier send was still running")
  }

  @Test func aPlainQuitLeavesNothingToLiftAtTheNextOpen() async throws {
    let calls = Calls(), pty = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    helper(m, calls: calls, ptyStarts: pty)
    m.installQuitHooks()
    try #require(QuitCoordinator.shared.hooks).stop()
    try? await Task.sleep(nanoseconds: 300_000_000)  // timing-ok: a window in which no call may come
    await m.startSdkMainAfterQuitStop(relaunch: false, poll: 0.01, wait: 0.05)
    #expect(pty.list.isEmpty && !calls.list.contains(Self.startCall))
  }

  @Test func theOwnersPlainStopStandsAcrossTheOpen() async throws {
    let calls = Calls(), pty = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    helper(m, calls: calls, ptyStarts: pty)
    try Data("2026-12-16T09:00:00.000Z\n".utf8).write(to: URL(fileURLWithPath: m.workersHome + "/" + SdkMainStop.stopMarkerFile))
    await m.startSdkMainAfterQuitStop(relaunch: false, poll: 0.01, wait: 0.05)
    #expect(pty.list.isEmpty)
  }

  @Test func theMenusStartAsksTheHelperAsTheOwnerWhateverTheOpenSettingSays() async throws {
    let calls = Calls(), pty = Calls()
    let m = try model(sdk: true, live: nil, calls: calls)
    defer { QuitCoordinator.shared.resetForTests(); SuperviseAgentHost.shared.resetForTests() }
    helper(m, calls: calls, ptyStarts: pty)
    let status = m.workersHome + "/" + SdkMainStop.statusFile
    try FileManager.default.createDirectory(atPath: m.workersHome, withIntermediateDirectories: true)
    try Data(#"{"phase":"stopped","stopReason":"user"}"#.utf8).write(to: URL(fileURLWithPath: status))
    defer { try? FileManager.default.removeItem(atPath: status) }
    m.configured = true
    #expect(m.sdkStartOffered, "Main is stopped: the menu offers Start")
    var cfg = m.supervisor.currentConfig()
    cfg.startSessionOnLaunch = false
    m.supervisor.updateConfig(cfg)
    m.startSdkMainFromMenu()
    #expect(await waitFor { pty.list.contains(Self.startCall) }, "the menu's Start sent nothing: \(calls.list)")
  }
}
