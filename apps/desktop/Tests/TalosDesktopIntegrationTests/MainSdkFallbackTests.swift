import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #1814: the check before the pane is stopped for the SDK, and the way back to the pane when the SDK gives up. The real supervisor, a real pty
/// and the fake claude; the status and login files are the ones the helper and the app write.
@Suite("Main's SDK fallback and config-folder check (real pty)", .serialized)
struct MainSdkFallbackTests {
  private func rig(_ runtime: String, scenario: String = "idle.sh", channels: Bool = false) throws -> Rig {
    let r = try Rig(.direct, scenario: scenario) { if !channels { $0.args = ["--dangerously-skip-permissions"] } }
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    try setRuntime(r, runtime)
    return r
  }

  private func setRuntime(_ r: Rig, _ value: String) throws {
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = ["runtime": value]
    try JSONSerialization.data(withJSONObject: o).write(to: url)
  }

  private func settle(_ r: Rig, _ n: Int = 6) {
    for _ in 0..<n {
      r.clock.advance(6)
      r.sup.tickNow()
      usleep(100_000)
    }
    r.sup.drain()
  }

  private func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

  private func runningFirstStart(_ r: Rig) {
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    r.sup.useProcessTable { [] }
  }

  private func writeStatus(_ r: Rig, reason: String, atMs: Double, startId: String? = nil, signedOut: Bool = false) throws {
    let stamp = ISO8601DateFormatter.string(from: Date(timeIntervalSince1970: atMs / 1000), timeZone: .gmt, formatOptions: [.withInternetDateTime, .withFractionalSeconds])
    var o: [String: Any] = ["phase": "stopped", "stopReason": reason, "startId": startId ?? "s-\(Int(atMs))", "supervisor": ["updated": stamp]]
    if signedOut { o["needsYou"] = ["kind": "dialog", "dialog": "login"] }
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: r.talosHome + "/supervisor-status.json"))
  }

  /// What the caller reads before it sends the start: the attempt on file.
  private func onFile(_ r: Rig) -> String? {
    SdkMainStop.anyStartId(of: FileManager.default.contents(atPath: r.talosHome + "/supervisor-status.json"))
  }

  private func folder(_ r: Rig, _ name: String, create: Bool = true) throws -> String {
    let path = r.root + "/" + name
    if create { try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true) }
    return path
  }

  // MARK: the check before the pane stops

  /// R1-3: the pane runs with folder X; the config's folder is Y by the time of the switch, so the SDK would run under Y (the next publish writes
  /// it). The old check compared today's environment with the file written from it, so it never saw this.
  @Test func aSwitchWhoseSdkFolderIsAnotherOneLeavesThePaneRunningAndTellsOnce() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    let x = try folder(r, "claude-x")
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = x }
    r.sup.drain()
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    let y = try folder(r, "claude-y")
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = y }  // the folder changed after the pane started
    r.sup.drain()
    try setRuntime(r, "sdk")
    settle(r, 5)
    #expect(r.sup.status.mainRuntime == .cli && alive(pid) && isRunning(r.phase()) && r.starts.count == 1, "the pane stays: \(r.phase()), \(r.audit)")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/run/main-sdk-switch"), "no hold was left")
    #expect(r.audit.components(separatedBy: "main_sdk_switch_refused").count == 2, "said once: \(r.audit)")
    #expect(!r.audit.contains("main_runtime_switch"), Comment(rawValue: r.audit))
    #expect(
      r.wait(10) { r.phonePosts.contains { $0.contains("uses the Claude folder \(x)") && $0.contains("SDK would use \(y)") } },
      "the pane's folder is named as the pane's: \(r.phonePosts)")
    // the folders agree again: the same wish now goes through
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = x }
    r.sup.drain()
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), \(r.audit)")
    #expect(r.wait(10) { !alive(pid) }, "the pane stopped only now")
  }

  // MARK: the helper is made current before a switch (#1806)

  /// A recorder for the switch's helper check: what it answers now, and how many times it was asked.
  final class Prep: @unchecked Sendable {
    private let lock = NSLock()
    private var _answer = SdkSwitchPrep.ready, _asked = 0
    var answer: SdkSwitchPrep { get { lock.withLock { _answer } } set { lock.withLock { _answer = newValue } } }
    var asked: Int { lock.withLock { _asked } }
    func ask() -> SdkSwitchPrep { lock.withLock { _asked += 1; return _answer } }
  }

  private func prepRig(_ prep: Prep) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    r.sup.setSdkSwitchPrep { prep.ask() }
    r.sup.drain()
    try setRuntime(r, "cli")
    return r
  }

  /// R1-4/R1-3: the check runs at the start of the switch, before the pane is held or stopped, and an idle pane (no start request ever follows) too.
  @Test func theHelperIsCheckedBeforeThePaneStopsAndBeforeMainSettlesOnTheSdk() throws {
    let prep = Prep()
    prep.answer = .busy  // holds the switch, so the look at what happened before the answer is stable
    let r = try prepRig(prep)
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setRuntime(r, "sdk")
    settle(r, 3)
    #expect(prep.asked >= 1 && alive(pid) && !r.audit.contains("main_runtime_switch"), "asked first, pane still up: \(r.audit)")
    prep.answer = .ready
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), \(r.audit)")
  }

  /// R1-1: a helper that could not be restarted keeps Main on its pane, tells the owner once, and the next look asks again.
  @Test func aRefusedHelperRestartKeepsThePaneAndTellsOnce() throws {
    let prep = Prep()
    prep.answer = .refused
    let r = try prepRig(prep)
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setRuntime(r, "sdk")
    settle(r, 12)
    #expect(r.sup.status.mainRuntime == .cli && alive(pid) && r.starts.count == 1 && !r.audit.contains("main_runtime_switch"), "\(r.phase()), \(r.audit)")
    #expect(prep.asked >= 2, "asked again, not a cached no")
    #expect(r.phonePosts.filter { $0.contains("older code") }.count == 1, "said once: \(r.phonePosts)")
    prep.answer = .ready
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "goes through once the helper is current: \(r.audit)")
  }

  // MARK: the way back when the SDK gives up

  private func onTheSdk(_ r: Rig) {
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
  }

  /// A stop the helper wrote now (after the app settled), as the helper would publish a give-up.
  private func giveUp(_ r: Rig, _ reason: String = "crash_loop") throws {
    r.clock.advance(6)
    try writeStatus(r, reason: reason, atMs: r.clock.wallMs() + 1000)
  }

  private func told(_ r: Rig) -> [String] { r.phonePosts.filter { $0.contains("back on Terminal") } }

  @Test func whenTheSdkGivesUpMainGoesBackToItsPaneAndTheOwnerIsToldOnce() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    #expect(r.starts.isEmpty)
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "the pane started: \(r.phase()), \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainFellBack && r.audit.contains("main_sdk_gave_up reason=crash_loop"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { settle(r, 1); return told(r).count == 1 }, "told once: \(r.phonePosts)")
    #expect(told(r)[0].contains("because the SDK stopped") && !told(r)[0].contains("could not start") && !told(r)[0].contains("Settings"), "one plain thing: \(told(r))")
    // the config still says sdk: the app does not push Main back at it
    settle(r, 6)
    #expect(r.sup.status.mainRuntime == .cli && r.starts.count == 1 && r.sup.status.mainRuntimeChange == nil, "\(r.phase()), \(r.audit)")
    #expect(told(r).count == 1)
  }

  /// Seen on a Mac: the pane stood at a question of Claude Code, and the chat said nothing until somebody answered it there.
  @Test func aCrashLoopIsToldByTalosItselfWhileThePaneIsNotUpYet() throws {
    let r = try rig("sdk", scenario: "dev-dialog-wait.sh", channels: true)  // never ready: it waits for this test
    defer { r.teardown() }
    let o = try #require((try JSONSerialization.jsonObject(with: Data(contentsOf: SystemPostFixture.url))) as? [String: Any])
    try JSONSerialization.data(withJSONObject: try #require(o["key_file"])).write(to: URL(fileURLWithPath: r.talosHome + "/bridge.key"))
    try "TALOS_APP_RELAY_URL=https://relay.example.com\n".write(toFile: r.talosHome + "/bridge.env", atomically: true, encoding: .utf8)
    let said = { r.agentsProbe.sent.compactMap { $0.httpBody.flatMap { String(data: $0, encoding: .utf8) } }.filter { $0.contains(CrashPost.stoppedInARow) }.count }
    onTheSdk(r)
    try giveUp(r)
    #expect(r.wait(10) { settle(r, 1); return said() == 1 }, "\(r.phase()), \(r.audit)")
    settle(r, 3)
    #expect(said() == 1 && !isRunning(r.phase()) && told(r).isEmpty, "once, before the pane is up: \(r.phase()), \(r.audit)")
  }

  /// R1-1: after a crash or relaunch the fallback is still there, though the give-up is older than the new launch.
  @Test func aRelaunchAfterTheFallbackKeepsMainOnItsPane() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    let pane = try #require(r.sup.status.childPid)
    r.sup.detach()
    kill(pane, SIGKILL)  // the app crashed and the pane went with it
    r.clock.advance(60)
    r.makeSupervisor()
    r.start()
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 2 }, "Main is on its pane again: \(r.phase()), \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainFellBack, "\(r.audit)")
  }

  /// R3-2: the ask's attempt is read by the caller before the start is sent. Here the queue is busy when the ask is processed, and by then the NEW
  /// attempt (the one the start began) has already given up: its own give-up must count, not be taken for the old attempt's.
  @Test func theNewAttemptsOwnGiveUpCountsEvenWhenTheAskIsProcessedLate() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() - 600_000, startId: "attempt-1")
    r.sup.noteSdkStartAsked(startId: onFile(r))  // the owner's first press: attempt-1 is the old one
    r.sup.drain()
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    settle(r, 3)
    #expect(r.starts.isEmpty && !r.audit.contains("main_sdk_gave_up"), "still on the SDK: \(r.audit)")
    let asked = onFile(r)  // a second press: the caller reads the attempt on file, then sends the start
    #expect(asked == "attempt-1")
    // timing-ok: the busy queue is the behaviour under test; the late ask only has to land after the new attempt's status is written
    r.sup.q.async { Thread.sleep(forTimeInterval: 0.6) }  // the queue is busy: the ask is processed late
    r.sup.noteSdkStartAsked(startId: asked)
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 5_000, startId: "attempt-2")  // the new attempt began and gave up meanwhile
    #expect(r.wait(40) { settle(r, 1); return r.audit.contains("main_sdk_gave_up") }, "the new attempt's own give-up counted: \(r.audit)")
  }

  // MARK: an update still waiting for its health proof, and a foreign bridge (0.1.36 batch B: never two Mains, never none)

  private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var v: Bool
    init(_ v: Bool) { self.v = v }
    var value: Bool { get { lock.withLock { v } } set { lock.withLock { v = newValue } } }
  }

  private final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [[String]] = []
    func add(_ a: [String]) { lock.withLock { items.append(a) } }
    var all: [[String]] { lock.withLock { items } }
  }

  private let commit = "c0ffee0123456789c0ffee0123456789c0ffee01"
  private let startedAt = "2026-12-16T00:00:00Z"

  /// A rig on the SDK whose "helper is running" answer a test flips (the test hook `sdkMainIdle`: true means nothing runs).
  private func rigWithLive(_ live: Flag) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = {
      $0.readsMainRuntime = true
      $0.sdkMainIdle = { !live.value }
    }
    r.makeSupervisor()
    try setRuntime(r, "sdk")
    return r
  }

  /// The old app's record for this version (as `prepare` leaves it): the swap's process is "alive" (a pid and a start the hook below answers), so
  /// the new app only waits. `ranAs`: what Main ran as when the swap began.
  private func writePending(_ r: Rig, ranAs: String = "sdk") throws {
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.root + "/co", old_ref: "main", old_head: "a", helper_pid: getpid(), started_at: ISOTime.string(Date().timeIntervalSince1970),
      helper_started: 4242)
    p.commit = commit
    p.main_runtime = ranAs
    try FileManager.default.createDirectory(atPath: r.talosHome + "/" + AutoUpdate.folder, withIntermediateDirectories: true)
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json"))
  }

  /// The new app (1.5.0) with the wiring's own pieces: the gate answer to the supervisor, the health proof of `AutoUpdateWiring` (here: Main on the
  /// SDK is not up, the pane proof is what a fallen-back pane would pass), and the helper's kickstart recorded by a fake `launchctl`.
  private func newApp(_ r: Rig, kicks: Calls, asked: Calls) -> AutoUpdater {
    var o = AutoUpdater.Options(talosHome: r.talosHome, appPath: r.root + "/Talos.app", appVersion: "1.5.0", keys: ReleaseTrust.testKeys)
    o.auditLogPath = r.root + "/updater-audit.log"
    var h = AutoUpdater.Hooks(settings: { (false, nil) }, checkout: { nil }, look: { [] }, post: { _ in }, env: { [:] })
    h.processStart = { _ in 4242 }
    let sup = r.sup!
    let home = r.talosHome
    let run: SuperviseAgentRunner.Run = { argv, _, _ in
      kicks.add(argv)
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    let helper = SdkHelperRestarter(uid: 501, via: run, started: { _ in nil })
    helper.beforeKick = {
      asked.add(["kick"])
      sup.noteSdkStartAsked(startId: SdkMainStop.anyStartId(of: FileManager.default.contents(atPath: home + "/" + SdkMainStop.statusFile)))
    }
    h.restartMainForUpdate = { c in helper.restartForUpdate(commit: c, bridgeOnOlderCode: true) {} }
    h.healthyAfterUpdate = { c, _ in
      let prior = AutoUpdate.priorProof(FileManager.default.contents(atPath: home + "/" + AutoUpdate.folder + "/pending.json"), commit: c)
      let b = BridgeStatus.decode(
        Data(
          (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(Date().timeIntervalSince1970 + 5))","updated_at":"\#(ISOTime.string(Date().timeIntervalSince1970))","bridge_commit":"\#(c.prefix(7))"}"#).utf8))
      let onSdk = sup.status.mainRuntime == .sdk
      return AutoUpdate.healthyAfterUpdate(
        mainRunning: sup.status.phase == .running, bridge: b, now: Date(), pidAlive: { $0 == 4242 }, commit: c, since: Date(timeIntervalSince1970: 0), bridgeUnderMain: true,
        sdk: onSdk ? AutoUpdate.SdkProof(mainUp: sup.status.sdkMainUp, helperStart: nil, mainStart: nil) : nil,
        bridgeWasOnTarget: prior.bridge, helperWasOnTarget: prior.helper, fellBackFromSdk: prior.onSdk && sup.status.mainFellBack)
    }
    let u = AutoUpdater(options: o, hooks: h)
    sup.setUpdateGate { [weak u] in u?.healthGateOpen() ?? false }
    return u
  }

  private func tellsBackOnTerminal(_ r: Rig) -> Bool { !told(r).isEmpty }
  private func markExists(_ r: Rig) -> Bool { FileManager.default.fileExists(atPath: r.talosHome + "/run/talos-main-sdk-fellback") }

  /// R1-6 A, B, D: the release is pending and unproven. A give-up of the old helper's child (S0, on file before the kickstart) and the kickstarted
  /// helper's own (S1) both leave Main where it is: the gate decides (it cannot pass), and no pane, no mark and no line say otherwise.
  @Test func anUnsettledUpdateIsNotAnsweredByAFallbackAndTheGateRollsBack() throws {
    let live = Flag(false)
    let r = try rigWithLive(live)
    defer { r.teardown() }
    onTheSdk(r)
    try writePending(r)
    let kicks = Calls(), asked = Calls()
    let u = newApp(r, kicks: kicks, asked: asked)
    // (A) S0: the old helper's child gave up during the swap, and is on file before the kickstart
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 1000, startId: "S0")
    u.tick()  // reportHealthIfDue: the helper is kickstarted onto the release
    #expect(kicks.all.contains { $0.contains("kickstart") } && asked.all.count == 1, "the kick was made and noted: \(kicks.all)")
    settle(r, 6)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !markExists(r) && !tellsBackOnTerminal(r) && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
    // (B) S1: the kickstarted helper gives up too: still no fallback, the proof cannot pass, so the gate (not this app) rolls the update back
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 5000, startId: "S1")
    settle(r, 6)
    u.tick()
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !markExists(r) && !tellsBackOnTerminal(r), Comment(rawValue: r.audit))
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/" + AutoUpdate.folder + "/" + AutoUpdate.healthFileName("1.5.0")), "no health report: the swap rolls back")
    #expect(u.healthGateOpen())
    // the control: with the gate closed (the update settled) the same give-up IS answered by the pane
    try FileManager.default.removeItem(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json")
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(markExists(r) && r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  /// R2-1: a start that stopped because Claude is signed out is the sign-in flow's: the app does not fall back (the helper keeps its bridge and
  /// stays on the SDK, so a pane would meet it Blocked and leave no Main), whatever the heartbeat and the gate say.
  @Test func aSignedOutStopIsNotAGiveUpToFallBackFrom() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    // the owner turned auto-restart off: a crash that stays stopped is not a give-up either (R2-4)
    try giveUp(r, "crashed_no_auto_restart")
    settle(r, 5)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
    r.clock.advance(6)
    try writeStatus(r, reason: "start_failed", atMs: r.clock.wallMs() + 1000, startId: "login-1", signedOut: true)
    settle(r, 5)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !markExists(r) && !tellsBackOnTerminal(r) && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
    try writeStatus(r, reason: "start_failed", atMs: r.clock.wallMs() + 2000, startId: "plain-1")  // the control: the same stop with no login pending falls back
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(markExists(r))
  }

  /// R1-2 (2): the release was reached from Main on the SDK, the SDK gave up and a pane runs: the pane proof must not keep the release.
  @Test func aPaneAfterAFallbackNeverPassesTheProofOfAReleaseReachedFromTheSdk() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    try writePending(r, ranAs: "sdk")
    let pending = FileManager.default.contents(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json")
    let prior = AutoUpdate.priorProof(pending, commit: commit)
    #expect(prior.onSdk)
    let now = Date()
    let b = BridgeStatus.decode(
      Data(
        (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(now.timeIntervalSince1970 + 5))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970))","bridge_commit":"\#(commit.prefix(7))"}"#).utf8))
    func healthy(fellBack: Bool) -> Bool {
      AutoUpdate.healthyAfterUpdate(
        mainRunning: true, bridge: b, now: now, pidAlive: { $0 == 4242 }, commit: commit, since: Date(timeIntervalSince1970: 0), bridgeUnderMain: true, fellBackFromSdk: prior.onSdk && fellBack)
    }
    #expect(healthy(fellBack: false), "the control: the same pane proof passes when the SDK did not give up")
    #expect(!healthy(fellBack: true))
    try writePending(r, ranAs: "cli")
    #expect(!AutoUpdate.priorProof(FileManager.default.contents(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json"), commit: commit).onSdk)
  }
}
