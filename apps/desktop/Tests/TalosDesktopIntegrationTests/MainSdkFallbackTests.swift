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

  // MARK: an update still waiting for its health proof, and a foreign bridge (0.1.36 batch B: never two Mains, never none)

  private let commit = "c0ffee0123456789c0ffee0123456789c0ffee01"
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

  private func tellsBackOnTerminal(_ r: Rig) -> Bool { !told(r).isEmpty }
  private func markExists(_ r: Rig) -> Bool { FileManager.default.fileExists(atPath: r.talosHome + "/run/talos-main-sdk-fellback") }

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
