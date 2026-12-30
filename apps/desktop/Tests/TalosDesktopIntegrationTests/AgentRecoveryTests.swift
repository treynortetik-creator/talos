import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

private extension Rig {
  var statusPath: String { talosHome + "/status.json" }
  /// What the fake `talos-app` was asked for: the restore calls only (the crash-loop post is recorded there too).
  var restoreCalls: [String] { posts.filter { $0.hasPrefix("restore-last-good") } }
  var recovered: [AgentRecovery.Outcome] {
    allEvents.compactMap { if case .recovered(let o) = $0 { return o } else { return nil } }
  }
  /// What the phone was told about an automatic restore.
  var restorePosts: [String] { phonePosts.filter { $0.contains("last good setup") } }
  /// What the slow fake `talos-app` was started with and saw (see its header): for the failure message, and for telling a missing
  /// release from a wrong environment.
  var restoreDump: String { ((try? String(contentsOfFile: root + "/restore-env.txt", encoding: .utf8)) ?? "<none>").prefix(3000).description }
  /// Lets the slow fake `talos-app` finish its restore.
  func release() { FileManager.default.createFile(atPath: stateDir + "/release", contents: Data()) }
  /// What the automatic restore runs: one argv element for the folder, so a name with spaces or quotes is still one argument.
  var restoreArgv: String { "restore-last-good --yes --newest-start --agent-dir \(agentDir)" }
  func audited(_ event: String) -> Int { audit.components(separatedBy: " \(event)").count - 1 }

  /// A status file whose last heartbeat was `seconds` ago on the jumping clock, and whose bridge process does not exist.
  func writeDeadBridge(heartbeatAgo seconds: Double) throws {
    let stamp = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: clock.wallMs() / 1000 - seconds))
    try #"{"v":1,"pid":2000000000,"mode":"live","relay":{"connected":true},"updated_at":"\#(stamp)"}"#.write(
      toFile: statusPath, atomically: true, encoding: .utf8)
  }

  /// A status file for a live bridge (this process's pid) that updated just now, and one tick so the supervisor sees it.
  func seeBridgeUp() throws {
    let stamp = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: clock.wallMs() / 1000))
    try #"{"v":1,"pid":\#(getpid()),"mode":"live","relay":{"connected":true},"updated_at":"\#(stamp)"}"#.write(
      toFile: statusPath, atomically: true, encoding: .utf8)
    sup.tickNow()
  }

  /// The bridge was seen up, then down; one tick after the limit has passed, the automatic restore starts.
  func bridgeGoesDown() throws {
    try seeBridgeUp()
    try writeDeadBridge(heartbeatAgo: 1)
    sup.tickNow()
    clock.advance(AgentRecovery.bridgeDownLimit)
  }

  /// Ticks until `cond` holds. The tick reads the request file and starts the restore; the restore itself runs off the queue.
  func tickUntil(_ timeout: Double = 30, _ cond: () -> Bool) -> Bool {
    wait(timeout) { sup.tickNow(); return cond() }
  }

  /// Starts a plain session and waits until it is running and the fake has logged its start. A request that comes sooner would stop
  /// the fake before it logs, and the test would count one start too few.
  func startPlain() {
    start()
    #expect(wait(10) { sup.tickNow(); return isRunning(phase()) && starts.count == 1 }, "\(phase()), starts \(starts)")
  }

  /// A session with no dialog, so it is `running` as soon as it starts.
  static func plain(_ kind: HostKind, talosApp: String = "talos-app", scenario: String = "idle.sh") throws -> Rig {
    try Rig(kind, scenario: scenario) { c in
      c.args = ["--dangerously-skip-permissions"]
      c.talosAppCommand = [Rig.fixtures + "/" + talosApp]
    }
  }
}

@Suite("Phone requests: Stop, rate, lock, notices (real pty, fake talos-app)", .serialized)
struct AgentRequestRulesIntegrationTests {
  private func stopsSettled(_ r: Rig) -> Bool { r.wait(10) { r.sup.tickNow(); return stopReason(r.phase()) == .user } }

  // Stop wins over a restore that is already running
  @Test(.enabled(if: Rig.hasTmux))
  func aStopPressedWhileTheRestoreRunsIsNotRestartedOver() throws {
    let r = try Rig.plain(.tmux, talosApp: "talos-app-slow")
    defer { r.teardown() }
    r.startPlain()

    try r.bridgeGoesDown()
    #expect(r.tickUntil { r.audited("restore_start") == 1 }, "audit: \(r.audit)")
    r.sup.stop()
    #expect(stopsSettled(r), "stopped by the owner: \(r.phase())")
    r.release()
    #expect(r.wait(20) { r.sup.tickNow(); return r.audited("restore code=") == 1 }, "the restore finished: \(r.audit) restore child: \(r.restoreDump)")
    #expect(r.wait(10) { r.sup.tickNow(); return r.recovered.count == 1 }, "the owner is told: \(r.recovered)")
    // The restore child gets the intended environment on either host: the release it polls is this rig's, and the Talos home is set.
    #expect(r.restoreDump.contains("polling \(r.stateDir)/release") && r.restoreDump.contains("TALOS_APP_HOME=\(r.talosHome)"), "\(r.restoreDump)")
    r.sup.drain()
    #expect(r.starts.count == 1, "no restart over the owner's Stop: \(r.starts)")
    #expect(stopReason(r.phase()) == .user, "still stopped: \(r.phase())")
    #expect(r.wait(10) { r.restorePosts.count == 1 }, "the phone is told the restore ran: \(r.posts)")
    #expect(r.restorePosts.first?.contains("but it was not restarted") == true, "and that nothing restarted: \(r.restorePosts)")
  }

  // The agent can write .mcp.json; it must not pick the program the restore runs
  @Test func aRestoreNeverRunsTheProgramNamedInTheAgentFoldersMcpJson() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { c in
      c.args = ["--dangerously-skip-permissions"]
      c.talosAppCommand = []  // the owner set none, and there is none on the login PATH
    }
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.agentDir + "/bridge/src", withIntermediateDirectories: true)
    try "".write(toFile: r.agentDir + "/bridge/src/cli.ts", atomically: true, encoding: .utf8)
    let mcp = #"{"mcpServers":{"talos-app":{"command":"\#(Rig.fixtures)/talos-app","args":["--cwd","\#(r.agentDir)/bridge"]}}}"#
    try mcp.write(toFile: r.agentDir + "/.mcp.json", atomically: true, encoding: .utf8)
    r.startPlain()

    try r.bridgeGoesDown()
    #expect(r.tickUntil { r.recovered == [.restoreSkipped] }, "events: \(r.recovered), audit: \(r.audit)")
    r.sup.drain()
    #expect(r.posts.isEmpty, "nothing was run: \(r.posts)")
    #expect(r.backgroundRuns.count == 0, "and no phone post was started (it would find that program too)")
    #expect(r.audited("restore_skipped") == 1, "\(r.audit)")
    #expect(r.starts.count == 1, "and nothing restarted")
  }
}

@Suite("Automatic restore (real pty, fake talos-app)")
struct AgentAutoRestoreIntegrationTests {
  // 2. a crash loop restores once, then restarts once
  @Test(.enabled(if: Rig.hasTmux))
  func aCrashLoopRestoresOnceThenRestartsOnceAndNeverLoops() throws {
    // Start 1 crashes when the test says so, after the human Enter: a late poll still sees it running.
    let r = try Rig(.tmux, scenario: "crash-loop.sh", env: ["FAKE_CRASH_ON_FILE": "1"])
    defer { r.teardown() }
    try crashLoopRestoresOnce(r)
  }

  private func crashLoopRestoresOnce(_ r: Rig) throws {
    try coldStartConfirmed(r)
    FileManager.default.createFile(atPath: r.stateDir + "/crash-now", contents: Data())  // now start 1 crashes
    #expect(r.wait(60) { r.audited("restore_start") == 1 }, "phase \(r.phase()), audit: \(r.audit)")
    #expect(r.wait(30) { r.starts.count == 7 }, "the one restart: \(r.starts.count)")
    // The restarted session crashes at once and the loop stops it again. That is not a reason for a second restore.
    // Seven starts, seven crashes, however each was audited (`exit`, `restart_failed`, or the restore start's `start_failed`).
    #expect(r.wait(30) { r.loopStopped && r.crashes >= 7 }, "\(r.phase()), \(r.audit)")
    for _ in 0..<3 { r.sup.tickNow() }
    r.sup.drain()
    #expect(r.audited("restore_start") == 1, "the latch holds: \(r.audit)")
    #expect(r.restoreCalls == [r.restoreArgv], "the newest start version only, for this agent folder")
    #expect(r.starts.count == 7, "no loop")
    // the owner's phone is told about the loop once, not twice
    #expect(r.wait(5) { r.crashPosts.count == 1 }, "\(r.posts)")
    #expect(r.crashPosts.first == "post general " + CrashPost.stoppedInARow)
    #expect(r.allEvents.contains(.stoppedRestarting))
    #expect(r.crashes == 7, "seven starts, seven crashes, however each was audited: \(r.audit)")
  }
}
