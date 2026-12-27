import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Main's runtime (SupervisorMainRuntime.swift): the real supervisor, a real pty and the fake claude. desktop.json's `main.runtime` decides
/// whether a pane exists; a change applies only at Main's idle.
@Suite("Main's runtime (real pty)", .serialized)
struct MainRuntimeSupervisorTests {
  private func rig(_ runtime: String?, scenario: String = "idle.sh", session: DesktopConfig.Session? = nil, env: [String: String] = [:]) throws -> Rig {
    let r = try Rig(.direct, scenario: scenario, env: env, session: session) { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    if scenario == "idle-stubborn.sh" { r.timings.stopGrace = 10 }  // longer than one `settle` (6 s), or a look could miss the whole stop
    r.makeSupervisor()
    if let runtime { try setRuntime(r, runtime) }
    return r
  }

  /// desktop.json's `main.runtime`, as the owner (or the app's setting) would write it: every other key stays as it is.
  private func setRuntime(_ r: Rig, _ value: Any?) throws {
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = value.map { ["runtime": $0] }
    try JSONSerialization.data(withJSONObject: o).write(to: url)
  }

  private func switchFile(_ r: Rig) -> String? { try? String(contentsOfFile: r.talosHome + "/run/main-sdk-switch", encoding: .utf8) }

  /// The first-hold time (epoch ms) in `run/main-sdk-switch-first`; nil when there is no file or it is not a number. The switch file itself
  /// must stay the bare word `queue`: a bridge that only knows the word (an adopted pane's child) reads nothing else as a hold.
  private func holdFirstMs(_ r: Rig) -> Double? {
    guard switchFile(r) == "queue", let text = try? String(contentsOfFile: r.talosHome + "/run/main-sdk-switch-first", encoding: .utf8) else { return nil }
    return Double(text.trimmingCharacters(in: .whitespacesAndNewlines))
  }

  private func setActivity(_ r: Rig, _ status: String) throws {
    let pid = try #require(r.sup.status.childPid)
    let path = r.agentsDir + "/\(pid).json"
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    o["status"] = status
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: path))
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity == status }, "the list says \(status): \(r.sup.status.agentActivity as Any)")
  }

  private func runningFirstStart(_ r: Rig) {
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    r.sup.useProcessTable { [] }  // the real list holds the fake agent's own `sleep`
  }

  /// Ticks for a moment, the clock past a re-read of the config each time.
  private func settle(_ r: Rig, _ n: Int = 3) {
    for _ in 0..<n {
      r.clock.advance(6)
      r.sup.tickNow()
      usleep(100_000)
    }
    r.sup.drain()
  }

  private func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

  // MARK: sdk: no pane

  /// The helper (the bridge's supervisor) restarts SDK Main and reads agent-request.json for it; the app's supervisor cannot restart it, so it leaves the file (#1415).
  @Test func onTheSdkNoPaneIsLaunchedAndTheRestartRequestIsLeftToTheHelper() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    let path = r.talosHome + "/" + AgentRequest.fileName
    let ts = Int(r.clock.wallMs())
    try #"{"v":1,"control_id":"req-sdk-1","action":"restart","ts":\#(ts)}"#.write(toFile: path, atomically: true, encoding: .utf8)
    settle(r)
    #expect(FileManager.default.fileExists(atPath: path), "the request was taken: \(r.audit)")
    #expect(!r.audit.contains("agent_request"), "nothing was decided about it: \(r.audit)")
    r.sup.attachOrStart(allowColdStart: true)
    r.sup.restartCold()
    r.sup.start()
    r.sup.startNewConversation()
    settle(r)
    #expect(r.starts.isEmpty, "no pane was launched: \(r.starts)")
    #expect(r.sup.status.childPid == nil && r.phase() == .idle, "\(r.phase())")
    #expect(r.sup.status.needsYou == nil && r.sup.status.mainRuntime == .sdk && r.sup.status.mainRuntimeChange == nil)
  }

  // MARK: cli to sdk: at idle, quietly

  @Test func aSwitchToTheSdkWaitsForTheTurnThenStopsThePaneQuietly() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainRuntimeChange == nil)
    let pid = try #require(r.sup.status.childPid)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    #expect(r.sup.status.mainRuntimeChange == .sdk && r.sup.status.mainRuntime == .cli, "the change is read and waits")
    #expect(holdFirstMs(r) != nil, "Main's inbound is held while it waits for its idle")
    #expect(isRunning(r.phase()) && alive(pid) && r.starts.count == 1, "the turn is not cut: \(r.phase())")

    try setActivity(r, "idle")
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(switchFile(r) == nil, "the hold is removed once the switch is done")
    #expect(r.wait(10) { !alive(pid) }, "the pane is gone")
    #expect(r.starts.count == 1 && r.sup.status.childPid == nil && r.sup.status.needsYou == nil, "\(r.starts)")
    settle(r)
    #expect(r.starts.count == 1 && r.phase() == .idle, "nothing starts it again: \(r.phase())")
  }

  @Test func aPaneThatDiesWhileTheSwitchWaitsIsNotRestarted() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    kill(pid, SIGKILL)
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.starts.count == 1, "the crash restart left the pane alone: \(r.starts)")
    #expect(switchFile(r) == nil)
  }

  // MARK: sdk to cli: the same session, resumed

  @Test func aSwitchBackToTheTerminalResumesTheSameSession() throws {
    let dump = TestTemp.base + "/talos-d1-\(UUID().uuidString.prefix(8))"
    defer { for n in 1...2 { try? FileManager.default.removeItem(atPath: "\(dump).\(n)") } }
    let r = try rig("sdk", session: DesktopConfig.Session(id: Rig.sessionId), env: ["FAKE_ARGV_DUMP": dump])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    try setRuntime(r, "cli")
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainRuntimeChange == nil)
    let argv = ((try? String(contentsOfFile: "\(dump).1", encoding: .utf8)) ?? "").split(separator: "\n").map { String($0.dropFirst().dropLast()) }
    #expect(argv.contains("--resume=" + Rig.sessionId), Comment(rawValue: "the same conversation: \(argv)"))
    #expect(switchFile(r) == nil)
  }

  /// The owner's Stop stands until the owner's Start: a change of runtime moves a stopped agent, and starts it on neither side.
  /// `midMove`: Stop is pressed while the move's own stop of the pane is still going on.
  @Test(arguments: [(true, false), (false, false), (true, true)]) func aStoppedAgentStaysStoppedWhenItsRuntimeChanges(pressedStop: Bool, midMove: Bool) throws {
    let r = try rig("cli", scenario: midMove ? "idle-stubborn.sh" : "idle.sh")
    defer { r.teardown() }
    let taken = Flag(), told = Flag(), quit = Flag()
    r.sup.setHelperStop { q in (told.on, quit.on) = (true, q); return taken.on }
    if midMove {
      runningFirstStart(r)
      #expect(r.wait(20) { FileManager.default.fileExists(atPath: r.stateDir + "/stubborn-ready") }, "it ignores SIGTERM by now")
      try setRuntime(r, "sdk")
      #expect(r.wait(20) { settle(r, 1); return r.phase() == .stopping }, "the move has begun: \(r.audit)")
    } else { r.sup.attachOrStart(allowColdStart: false) }
    if pressedStop { r.sup.stop() }
    r.sup.drain()
    try setRuntime(r, "sdk")
    #expect(r.wait(1) { settle(r, 1); return told.on }, "the helper is told: \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli, "not before the helper took the Stop: from then on it starts Main by itself")
    taken.on = true
    #expect(r.wait(1) { r.clock.advance(30); settle(r, 1); return r.sup.status.mainRuntime == .sdk } && quit.on == !pressedStop)
    try Data("2026-01-01T00:00:00Z\n".utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + SdkMainStop.stopMarkerFile))
    try setRuntime(r, "cli")
    settle(r, 2)
    #expect(r.sup.status.mainRuntime == .cli && r.phase() == .stopped(.user) && r.starts.count == (midMove ? 1 : 0), "\(r.phase()), \(r.audit)")
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "the owner's own Start still does: \(r.phase())")
  }

  @Test(arguments: [false, true]) func theSdkHostMustBeIdleBeforeThePaneComesBack(stopPressed: Bool) throws {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    let turn = Flag()
    r.tuneOptions = { o in
      o.readsMainRuntime = true
      o.sdkMainIdle = { !turn.on }
    }
    r.makeSupervisor()
    defer { r.teardown() }
    try setRuntime(r, "sdk")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    turn.on = true
    try setRuntime(r, "cli")
    settle(r)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntimeChange == .cli, "waits while the SDK turn runs: \(r.starts)")
    if stopPressed { r.sup.stop() }
    turn.on = false
    settle(r, stopPressed ? 3 : 0)
    if stopPressed {
      #expect(r.starts.isEmpty && r.phase() == .stopped(.user) && r.sup.status.mainRuntime == .cli, "\(r.phase()), \(r.audit)")
      r.start()
    }
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
  }

  // MARK: the app's side of the bridge's SDK host (#238)

  /// #1441 (VM repro): sdk_default turned on while the app's own pane Main sat in a start that never finished (`startStalled`). The switch waited
  /// for `.running` and a quiet look, neither of which a stalled start ever gives, so nothing stopped the pane and the bridge never saw it gone
  /// until the app quit. A start that has stalled has no turn to cut: the pane is stopped, and only then is the SDK told it may start.
  @Test(.enabled(if: Rig.hasTmux)) func aStalledPaneStartIsStoppedForTheSdkWithNoQuit() throws {
    var t = Supervisor.Timings()
    t.tick = 0.2
    t.agentsPoll = 0.5
    t.dialogStall = 0
    t.stopGrace = 3
    let r = try Rig(.tmux, scenario: "silent-then-login.sh", timings: t)
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    defer { r.teardown() }
    r.start()
    #expect(r.wait(60) { r.clock.advance(60); r.sup.tickNow(); return r.sup.status.needsYou == .startStalled }, "audit: \(r.audit)")
    let pane = try #require(r.sup.status.childPid)
    try setRuntime(r, "sdk")
    #expect(
      r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle },
      "\(r.phase()), audit: \(r.audit)")
    #expect(!alive(pane), "the stalled pane's process is gone before the SDK may start: \(r.audit)")
    let file = try String(contentsOfFile: r.talosHome + "/run/main-app-pane", encoding: .utf8)
    #expect(file.contains(#""active":"sdk""#) && file.contains(#""pane_pid":0"#), "the bridge is told no pane runs: \(file)")
    #expect(r.starts.count == 1, "no second pane was started: \(r.audit)")
  }

  @Test func theSwitchBackWaitsWhileTheLiveFileHoldsAndGoesOnceItIsStale() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { [unowned r] o in
      o.readsMainRuntime = true
      o.readsSdkLive = true
    }
    r.makeSupervisor()
    defer { r.teardown() }
    try setRuntime(r, "sdk")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try FileManager.default.createDirectory(atPath: r.talosHome + "/run", withIntermediateDirectories: true)
    let at = Int64(r.clock.wallMs())
    try Data(#"{"pid":\#(getpid()),"at":\#(at)}"#.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + MainSdkLive.file))
    try setRuntime(r, "cli")
    settle(r)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntimeChange == .cli, "a fresh file with a live pid: the SDK Main still runs: \(r.starts)")
    r.clock.sleep(100)  // nothing rewrote the file: it is stale now, and the app sees it so for the first time
    settle(r, 1)
    #expect(r.starts.isEmpty, "a stale file with a live pid is waited on, not trusted gone: \(r.starts)")
    r.clock.advance(120)  // 120 s of the app's clock with no rewrite: a reused pid
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
  }

  private func writeLive(_ r: Rig, pid: Int32, at: Double) throws {
    try FileManager.default.createDirectory(atPath: r.talosHome + "/run", withIntermediateDirectories: true)
    try Data(#"{"pid":\#(pid),"at":\#(Int64(at))}"#.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + MainSdkLive.file))
  }

  private func liveRig() throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { o in
      o.readsMainRuntime = true
      o.readsSdkLive = true
    }
    r.makeSupervisor()
    return r
  }

  @Test func aColdStartOnCliWaitsWhileTheSdkMainRunsAndStartsWhenItStops() throws {
    let r = try liveRig()
    defer { r.teardown() }
    try writeLive(r, pid: getpid(), at: r.clock.wallMs())
    try setRuntime(r, "cli")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainWaitsOnSdkHost })
    settle(r)
    #expect(r.starts.isEmpty && r.phase() == .idle && r.sup.status.mainWaitsOnSdkHost, "no pane beside a live SDK Main: \(r.starts)")
    try FileManager.default.removeItem(atPath: r.talosHome + "/" + MainSdkLive.file)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    #expect(!r.sup.status.mainWaitsOnSdkHost)
  }

  private func paneFile(_ r: Rig) -> (active: String, pid: Int, at: Double)? {
    guard let d = FileManager.default.contents(atPath: r.talosHome + "/" + MainAppPane.file),
      let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let a = o["active"] as? String, let p = o["pane_pid"] as? Int,
      let t = (o["at"] as? NSNumber)?.doubleValue
    else { return nil }
    return (a, p, t)
  }

  @Test func theAppPaneFileFollowsTheRuntimeAndThePaneAndIsRewritten() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    let running = try #require(paneFile(r), "written once a pane runs: \(r.audit)")
    #expect(running.active == "cli" && running.pid == Int(pid))
    let mode = (try? FileManager.default.attributesOfItem(atPath: r.talosHome + "/" + MainAppPane.file)[.posixPermissions] as? Int) ?? 0
    #expect(mode == 0o600)
    r.clock.advance(31)
    r.sup.tickNow()
    let again = try #require(paneFile(r))
    #expect(again.at > running.at, "rewritten on the tick within 30 s (the bridge refuses one older than 90 s)")
    try setRuntime(r, "sdk")
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    let sdk = try #require(paneFile(r))
    #expect(sdk.active == "sdk" && sdk.pid == 0, "settled on the SDK with no pane child: \(sdk)")
  }

}

private final class Flag: @unchecked Sendable {
  private let lock = NSLock()
  private var v = false
  var on: Bool {
    get { lock.withLock { v } }
    set { lock.withLock { v = newValue } }
  }
}
