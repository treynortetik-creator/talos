import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Main's runtime (SupervisorMainRuntime.swift): the real supervisor, a real pty and the fake claude. desktop.json's `main.runtime` decides
/// whether a pane exists; a change applies only at Main's idle.
@Suite("Main's runtime (real pty)", .serialized)
struct MainRuntimeSupervisorTests {
  private func rig(_ runtime: String?, session: DesktopConfig.Session? = nil, env: [String: String] = [:]) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh", env: env, session: session) { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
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
  private func settle(_ r: Rig, _ n: Int = 6) {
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
  @Test func onTheSdkTheAppLeavesTheRestartRequestToTheHelper() throws {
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
  }

  @Test func onTheSdkNoPaneIsLaunchedByAnyWayOfStarting() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    r.start()  // sup.start(): a cold start
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    r.sup.attachOrStart(allowColdStart: true)
    r.sup.restartCold()
    r.sup.start()
    r.sup.startNewConversation()
    settle(r)
    #expect(r.starts.isEmpty, "no pane was launched: \(r.starts)")
    #expect(r.sup.status.childPid == nil && r.phase() == .idle, "\(r.phase())")
    #expect(r.sup.status.needsYou == nil && r.sup.status.mainRuntime == .sdk && r.sup.status.mainRuntimeChange == nil)
    #expect(!r.audit.contains(" start kind="), "nothing was started: \(r.audit)")
  }

  @Test func theDefaultFlagAloneMakesItTheSdk() throws {
    let r = try rig(nil)
    defer { r.teardown() }
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["sdk_default"] = true
    try JSONSerialization.data(withJSONObject: o).write(to: url)
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk }, "\(r.phase())")
    #expect(r.starts.isEmpty)
  }

  @Test func theTerminalIsStartedAsAlways() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainRuntimeChange == nil)
  }

  @Test func aValueThatIsNeitherFallsBackToTheTerminalAndTheAuditNamesTheFieldNotTheValue() throws {
    let r = try rig("tmux")
    defer { r.teardown() }
    runningFirstStart(r)
    #expect(r.sup.status.mainRuntime == .cli && r.starts.count == 1, "Main starts on the default: \(r.phase())")
    let said = r.audit.split(separator: "\n").filter { $0.contains("main_runtime_skipped") }
    #expect(said.count == 1 && said[0].contains("field=main.runtime") && !said[0].contains("tmux"), "\(r.audit)")
  }

  // MARK: cli to sdk: at idle, quietly

  @Test func aSwitchToTheSdkWaitsForTheTurnThenStopsThePaneQuietly() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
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
    #expect(r.audit.contains(" main_runtime_switch to=sdk"), Comment(rawValue: r.audit))
    settle(r)
    #expect(r.starts.count == 1 && r.phase() == .idle, "nothing starts it again: \(r.phase())")
  }

  /// #1803: claude's long-lived git helper under Main's pane is not work: the switch completes and the inbound hold ends.
  @Test func aLongLivedGitHelperUnderMainDoesNotHoldTheSwitchOrItsInbound() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    let pane = try #require(r.sup.status.childPid)
    let argv = ["/bin/sh", "-c", "exec 3<&0; \"$@\" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper", "sh", "/usr/bin/git", "fsmonitor--daemon", "run"]
    r.sup.useProcessTable {
      [
        BackgroundWork.Proc(pid: pane, ppid: 1, name: "2.1.345", argv: ["/home/alex/.local/share/claude/versions/2.1.345"]),
        BackgroundWork.Proc(pid: 4_242_001, ppid: pane, name: "sh", argv: argv),
        BackgroundWork.Proc(pid: 4_242_002, ppid: 4_242_001, name: "git", argv: ["/usr/bin/git", "fsmonitor--daemon", "run"]),
      ]
    }
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    #expect(holdFirstMs(r) != nil, "inbound is held while Main is busy")
    try setActivity(r, "idle")
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(switchFile(r) == nil, "the hold is released once the switch is done")
  }

  @Test func aChangeTakenBackBeforeIdleReleasesTheHoldAndCutsNothing() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    #expect(holdFirstMs(r) != nil)
    try setRuntime(r, "cli")
    settle(r)
    #expect(switchFile(r) == nil, "the hold ends with the change")
    #expect(isRunning(r.phase()) && alive(pid) && r.sup.status.mainRuntimeChange == nil)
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
    #expect(r.starts.isEmpty)
    try setRuntime(r, "cli")
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainRuntimeChange == nil)
    let argv = ((try? String(contentsOfFile: "\(dump).1", encoding: .utf8)) ?? "").split(separator: "\n").map { String($0.dropFirst().dropLast()) }
    #expect(argv.contains("--resume=" + Rig.sessionId), Comment(rawValue: "the same conversation: \(argv)"))
    #expect(r.config.session.id == Rig.sessionId)
    #expect(switchFile(r) == nil)
  }

  @Test func theSdkHostMustBeIdleBeforeThePaneComesBack() throws {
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
    turn.on = false
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
  }

  // MARK: the app's side of the bridge's SDK host (#238)

  private func factsRig(_ runtime: String) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { o in
      o.readsMainRuntime = true
      o.sdkHostHook = Rig.hookSource
    }
    r.makeSupervisor()
    try setRuntime(r, runtime)
    return r
  }

  private func sealText(_ r: Rig) -> String? { try? String(contentsOfFile: SdkHostFacts.sealPath(talosHome: r.talosHome), encoding: .utf8) }

  @Test func onTheSdkFromAColdStartTheHostFactsArePublishedAndTheSealStaysFresh() throws {
    let r = try factsRig("sdk")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.starts.isEmpty, "no pane")
    #expect(FileManager.default.fileExists(atPath: SdkHostFacts.loginEnvPath(talosHome: r.talosHome)), "login-env.json is written with no pane: \(r.audit)")
    let first = try #require(sealText(r), "seal-ok is written with no pane: \(r.audit)")
    let mainFolder = Rig.realPath(r.agentDir)
    #expect(FileManager.default.fileExists(atPath: SdkHostFacts.profilePath(talosHome: r.talosHome, folder: mainFolder)), "Main's folder has its profile")
    r.clock.advance(11)
    r.sup.tickNow()
    let second = try #require(sealText(r))
    #expect(second != first, "the tick wrote the seal again (the bridge refuses one older than 120 s): \(first) then \(second)")
  }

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

  @Test func theHoldIsWrittenAgainWhileTheSwitchWaitsForIdle() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    #expect(holdFirstMs(r) != nil, "the hold says queue and its first time: \(switchFile(r) as Any)")
    // the bridge ignores a hold older than 120 s: a long turn must not let it lapse, so the app writes it again
    try FileManager.default.removeItem(atPath: r.talosHome + "/run/main-sdk-switch")
    r.clock.advance(31)
    r.sup.tickNow()
    #expect(holdFirstMs(r) != nil, "the wait wrote the hold again: \(r.audit)")
    try setActivity(r, "idle")
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    #expect(switchFile(r) == nil, "the release rule is as before: gone once the switch is done")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/run/main-sdk-switch-first"), "the first-time file goes with it")
  }

  @Test func aHoldRefreshedWhileTheSwitchWaitsKeepsItsFirstTime() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    let first = try #require(holdFirstMs(r), "the first write names its time: \(switchFile(r) as Any)")
    for round in 1...4 {
      try FileManager.default.removeItem(atPath: r.talosHome + "/run/main-sdk-switch")  // proves this is a fresh write, not the old file
      r.clock.advance(31)
      r.sup.tickNow()
      #expect(holdFirstMs(r) == first, "round \(round): the refresh carries the first time \(first), not its own: \(switchFile(r) as Any)")
    }
  }

  @Test func aLaterIndependentSwitchGetsAFreshHoldTime() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    try setActivity(r, "busy")
    try setRuntime(r, "sdk")
    settle(r)
    let first = try #require(holdFirstMs(r), "\(switchFile(r) as Any)")
    try setRuntime(r, "cli")  // the owner changed their mind: the wait ends and the hold is released
    settle(r)
    #expect(switchFile(r) == nil, "the hold is gone once the switch is cancelled")
    r.clock.advance(20 * 60)
    try setRuntime(r, "sdk")  // a new switch, twenty minutes later
    settle(r)
    let second = try #require(holdFirstMs(r), "the new switch holds again: \(switchFile(r) as Any)")
    #expect(second - first >= 19 * 60 * 1000, "a fresh time, not the old one: \(first) then \(second)")
  }

  @Test func aRestartedAppAdoptsTheFreshFirstTimeOfAHoldItLeftBehind() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    try setActivity(r, "busy")
    // a hold an earlier run of the app wrote (written just now, so fresh) that began ten minutes ago
    let earlier = Date().timeIntervalSince1970 * 1000 - 10 * 60 * 1000
    try FileManager.default.createDirectory(atPath: r.talosHome + "/run", withIntermediateDirectories: true)
    try "\(Int64(earlier))".write(toFile: r.talosHome + "/run/main-sdk-switch-first", atomically: true, encoding: .utf8)
    try setRuntime(r, "sdk")
    settle(r)
    #expect(holdFirstMs(r) == Double(Int64(earlier)), "the new run keeps the first time it found: \(switchFile(r) as Any)")
  }

  @Test func aLeftOverFirstTimeThatIsStaleOrAheadIsNotAdopted() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    runningFirstStart(r)
    try setActivity(r, "busy")
    let now = Date().timeIntervalSince1970 * 1000
    let path = r.talosHome + "/run/main-sdk-switch-first"
    try FileManager.default.createDirectory(atPath: r.talosHome + "/run", withIntermediateDirectories: true)
    try "\(Int64(now - 3_600_000))".write(toFile: path, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-300)], ofItemAtPath: path)  // old file: an earlier switch
    try setRuntime(r, "sdk")
    settle(r)
    let first = try #require(holdFirstMs(r))
    #expect(first > now - 60_000, "a stale leftover is replaced by this hold's own first time: \(first) vs \(now)")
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

  @Test func aMacsSleepKeepsALiveSdkMainRunningUntilTheAppHasWaitedOutARewrite() throws {
    let r = try liveRig()
    defer { r.teardown() }
    try setRuntime(r, "sdk")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try writeLive(r, pid: getpid(), at: r.clock.wallMs())
    try setRuntime(r, "cli")
    r.clock.sleep(3_600)  // the Mac sleeps an hour: the file is old by the wall clock, the pid lives
    settle(r, 2)
    #expect(r.starts.isEmpty, "waiting for the bridge's rewrite after the wake: \(r.starts)")
    try writeLive(r, pid: getpid(), at: r.clock.wallMs())  // the bridge woke and rewrote it
    r.clock.advance(60)
    settle(r, 2)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntimeChange == .cli, "a rewrite during the wait: still running: \(r.starts)")
    try Data("x".utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + MainSdkLive.file))  // bad JSON: gone at once
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
  }

  @Test func aDeadPidInTheLiveFileLetsThePaneStartAtOnce() throws {
    let r = try liveRig()
    defer { r.teardown() }
    try setRuntime(r, "sdk")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try writeLive(r, pid: 0x7ffffffe, at: r.clock.wallMs())  // fresh, but no such process
    try setRuntime(r, "cli")
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
  }

  @Test func theLiveFileIsReadFromTheSupervisorsHomeNotTheConfigEnv() throws {
    let r = try liveRig()
    defer { r.teardown() }
    // desktop.json's env names another home with no live file: the old read followed it and called the SDK Main idle
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["env"] = ["TALOS_APP_HOME": r.talosHome + "-elsewhere"]
    try JSONSerialization.data(withJSONObject: o).write(to: url)
    try setRuntime(r, "sdk")
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk })
    try writeLive(r, pid: getpid(), at: r.clock.wallMs())
    try setRuntime(r, "cli")
    settle(r)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntimeChange == .cli, "the supervisor's own home says the SDK Main runs: \(r.starts)")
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
