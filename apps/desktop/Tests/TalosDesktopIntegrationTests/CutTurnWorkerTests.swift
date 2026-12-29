import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Wave 0, 0.26 on the Mac: a thread session that dies in the middle of a turn is started again with the turn resumed, once, within 30
/// minutes. Real manager, real private tmux server (`talos-test-…`, never `-L talos`), a fake claude (`worker-turn.sh`) whose turn lasts
/// until the test says and that starts a tool of its own in a session of its own, as Claude Code does: the SIGKILL of the session's
/// group leaves it running, which is the very thing the reap is for. Every file here is in the rig's own mkdtemp folder.
@Suite("Cut turn: the Mac's worker manager", .serialized, .enabled(if: Rig.hasTmux), .enabled(if: HostProbe.runsAdHocAppleCopies, Comment(rawValue: HostProbe.adHocCopyRefusal)))
struct CutTurnWorkerTests {
  /// A copy of /bin/sleep signed ad hoc, so its environment can be read like any developer tool's (see worker-turn.sh).
  static func unrestrictedSleep(in dir: String) throws -> String {
    let path = dir + "/xsleep"
    try FileManager.default.copyItem(atPath: "/bin/sleep", toPath: path)
    let r = ProcessRunner.run(["/usr/bin/codesign", "-f", "-s", "-", path], env: ["PATH": "/usr/bin:/bin"], timeout: 30)
    #expect(r.ok, "codesign: \(r.err)")
    return path
  }

  final class Rig2 {
    let r: WorkerRig
    var tools: String { r.root + "/tools" }
    var dumps: String { r.root + "/dump" }
    var audit: String { r.root + "/audit.log" }
    var cutPath: String { CutTurn.path(talosHome: r.talosHome, threadId: "trip") }

    init(plan: Bool = false, shape: String = "zsh") throws {
      r = try WorkerRig(scenario: "worker-turn.sh")
      try FileManager.default.createDirectory(atPath: tools, withIntermediateDirectories: true)
      try FileManager.default.createDirectory(atPath: dumps, withIntermediateDirectories: true)
      r.env["FAKE_TOOL_DIR"] = tools
      r.env["FAKE_STATE_DIR"] = r.root + "/state"
      r.env["FAKE_ENV_DUMP"] = dumps + "/env"
      r.env["FAKE_ARGV_DUMP"] = dumps + "/argv"
      if plan { r.env["FAKE_PLAN"] = "1" }
      r.env["FAKE_TOOL_SHAPE"] = shape
      r.env["FAKE_TOOL_BIN"] = try CutTurnWorkerTests.unrestrictedSleep(in: tools)
      r.makeManager()
      // tmux keeps a pane's last output to the second, so the rig's half-second busy window reads continuous output as busy only half the
      // time; 3 s holds a pane that prints every tenth of a second busy throughout (the real window is 15 s)
      r.mgr.tune {
        $0.auditLogPath = self.audit
        $0.busyWindow = 3
      }
    }

    func pid(_ name: String) -> Int32? {
      (try? String(contentsOfFile: tools + "/" + name, encoding: .utf8)).flatMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
    func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }
    /// Every live process of one process group, read from the process table (a zombie is gone).
    func members(of pgid: Int32) -> [Int32] {
      let r = ProcessRunner.run(["/bin/ps", "-axo", "pid=,pgid=,stat="], env: ["PATH": "/usr/bin:/bin"], timeout: 20)
      return r.out.split(separator: "\n").compactMap { line -> Int32? in
        let f = line.split(separator: " ").map(String.init)
        guard f.count >= 3, Int32(f[1]) == pgid, !f[2].hasPrefix("Z") else { return nil }
        return Int32(f[0])
      }
    }
    /// The owner's tap on Park now: a wake whose reason is `control` (a wake without one is the governor's, which has no stop limit).
    func ownerPark() throws {
      let d = r.talosHome + "/workers/trip"
      try "{\"v\":1,\"thread_id\":\"trip\",\"message_ids\":[],\"at\":\"\(ISOTime.string(Date().timeIntervalSince1970))\",\"action\":\"park\",\"reason\":\"control\"}"
        .write(toFile: d + "/wake", atomically: true, encoding: .utf8)
    }
    func endTurns() { FileManager.default.createFile(atPath: tools + "/turn-done", contents: Data()) }
    var dumpText: (Int) -> String { { n in (try? String(contentsOfFile: self.dumps + "/env.\(n)", encoding: .utf8)) ?? "" } }
    func argv(_ n: Int) -> [String] {
      ((try? String(contentsOfFile: dumps + "/argv.\(n)", encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
    }
    func file() -> CutTurnFile { CutTurn.load(cutPath).file }
    var auditText: String { (try? String(contentsOfFile: audit, encoding: .utf8)) ?? "" }
    func teardown() {
      // the tools the fake started live in sessions of their own, so tmux's kill-server does not reach them
      if let names = try? FileManager.default.contentsOfDirectory(atPath: tools) {
        for n in names where n.hasSuffix(".pid") { if let p = pid(n), p > 1 { kill(-p, SIGKILL); kill(p, SIGKILL) } }
      }
      r.teardown()
    }

    /// Starts the thread, waits for the pointer to be typed and the tool to exist: a turn in progress, on file.
    func startTurn(_ n: Int) throws -> Int32 {
      try r.wake("trip")
      #expect(r.wait(15) { r.liveCount("trip") == n && r.typedLines.count >= 1 }, "\(r.why("trip"))")
      #expect(r.wait(10) { self.pid("tool.\(n).pid") != nil && r.rawEntry()?["turn_started_at"] is String }, "\(r.why("trip"))")
      return try #require(r.entry("trip")?.pane_pid)
    }
  }

  @Test func aCrashMidTurnIsRecordedThenTheNextStartResumesItAndReapsTheLeftoverTool() throws {
    let t = try Rig2()
    defer { t.teardown() }
    t.r.mgr.startTicking()
    let pane = try t.startTurn(1)
    let early = try #require(t.pid("early.1.pid")), tool = try #require(t.pid("tool.1.pid"))
    let nonce = try String(contentsOfFile: t.r.talosHome + "/workers/trip/nonce", encoding: .utf8)
    kill(-pane, SIGKILL)  // a crash: nobody asked, the turn was running
    #expect(t.r.wait(15) { t.r.state("trip") == "parked" && t.r.rawEntry()?["stopped_why"] as? String == "crash" }, "\(t.r.why("trip"))")
    let cut = try #require(t.file().pending, "the cut turn is on disk")
    #expect(cut.why == "crash" && cut.nonce == nonce && cut.from_rerun == false)
    #expect(cut.session_id == t.r.entry("trip")?.session_id)
    // the SIGKILL left both processes of the dead launch running: the real hazard
    #expect(t.members(of: tool).count >= 2 && t.alive(early), "setup: the group kill did not reach the tool's own group (a shell and its child)")
    t.endTurns()
    try t.r.wake("trip")
    #expect(t.r.wait(20) { t.r.liveCount("trip") == 2 }, "\(t.r.why("trip"))")
    // the second start is a resume that asks Claude Code to resume the turn: exactly the two names, with the two values
    #expect(t.r.wait(5) { !t.argv(2).isEmpty })
    #expect(t.argv(2).contains("[--resume]"), "\(t.argv(2))")
    let env2 = t.dumpText(2)
    #expect(env2.contains("CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1\n") && env2.contains("CLAUDE_CODE_RESUME_REASON=user_resume\n"))
    #expect(!t.dumpText(1).contains("CLAUDE_CODE_RESUME"), "the first start was an ordinary one")
    #expect(FileManager.default.fileExists(atPath: t.tools + "/rerun.2"), "the session itself saw the names")
    // the tool the cut turn started is gone (reaped by nonce), the one an earlier turn left is not
    #expect(t.r.wait(5) { t.members(of: tool).isEmpty }, "every process of the cut turn's tool group is gone, the shell and its children: \(t.auditText)")
    #expect(t.alive(early), "a process started before the turn is not the turn's work")
    // used up: no record to use again, the launch is remembered as a re-run
    #expect(t.file().pending == nil, "used up")
    #expect(t.auditText.contains("cut_turn_rerun") && !t.auditText.contains("reaped=0"), "\(t.auditText)")
  }

  @Test func anOwnersStopMidTurnRecordsNothing() throws {
    let t = try Rig2()
    defer { t.teardown() }
    t.r.mgr.tune { $0.stopLimit = 1.5 }
    t.r.mgr.startTicking()
    _ = try t.startTurn(1)
    try t.ownerPark()  // the owner's Park now; the turn does not end, so the stop limit cuts it
    #expect(t.r.wait(20) { t.r.state("trip") == "parked" }, "\(t.r.why("trip"))")
    #expect(t.r.rawEntry()?["stopped_why"] as? String == "owner")
    #expect(t.file() == CutTurnFile(), "an owner's stop is not a cut anyone wants undone")
    try t.r.wake("trip", action: "resume", ids: [])
    #expect(t.r.wait(20) { t.r.liveCount("trip") == 2 }, "\(t.r.why("trip"))")
    #expect(t.r.wait(5) { !t.argv(2).isEmpty })
    #expect(!t.dumpText(2).contains("CLAUDE_CODE_RESUME"))
  }
}

/// The reap on real processes (no tmux): TERM to everything at once, found by the record or by the nonce, stopped only while it is still
/// the process that was recorded.
@Suite("Cut turn: the reaper on real processes", .serialized)
struct CutTurnReaperTests {
  static let nonce = String(repeating: "5a", count: 16)
  static let other = String(repeating: "a5", count: 16)

  func spawn(_ bin: String, env: [String: String]) throws -> Process {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: bin)
    p.arguments = ["60"]
    p.environment = ["PATH": "/usr/bin:/bin"].merging(env) { _, b in b }
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    try p.run()
    return p
  }

  @Test(.enabled(if: HostProbe.runsAdHocAppleCopies, Comment(rawValue: HostProbe.adHocCopyRefusal))) func stopsOnlyTheLaunchsProcessesThatStartedAfterTheTurnBegan() throws {
    let dir = try CutTurnSandbox.make()
    var procs: [Process] = []
    defer {
      for p in procs where p.isRunning { kill(p.processIdentifier, SIGKILL) }
      CutTurnSandbox.remove(dir)
    }
    let bin = try CutTurnWorkerTests.unrestrictedSleep(in: dir)
    let early = try spawn(bin, env: ["TALOS_APP_WORKER_NONCE": Self.nonce])  // a server an earlier turn left on purpose
    procs.append(early)
    usleep(UInt32(2_300_000 * waitScale))  // past the clock's one second of grain
    let bound = Date().timeIntervalSince1970
    let tool1 = try spawn(bin, env: ["TALOS_APP_WORKER_NONCE": Self.nonce])
    let tool2 = try spawn(bin, env: ["TALOS_APP_WORKER_NONCE": Self.nonce])
    let otherLaunch = try spawn(bin, env: ["TALOS_APP_WORKER_NONCE": Self.other])
    let noNonce = try spawn(bin, env: [:])
    procs += [tool1, tool2, otherLaunch, noNonce]
    // the table is read from the real kernel: the nonce has to be readable on these for the test to mean anything
    let seen = CutTurnProcs.table(env: true) ?? []
    #expect(seen.contains { $0.pid == tool1.processIdentifier && $0.env == .readable(Self.nonce) }, "setup: the environment of a plain process is readable")
    let r = CutTurnReaper.reap(nonce: Self.nonce, startedAfter: bound, snapshot: nil)
    #expect(Set(r.killed) == [tool1.processIdentifier, tool2.processIdentifier], "\(r)")
    #expect(r.notKilled.isEmpty && !r.listingFailed)
    for p in [tool1, tool2] { p.waitUntilExit() }
    #expect(early.isRunning && otherLaunch.isRunning && noNonce.isRunning, "nothing else is touched")
  }
}

/// A fresh folder of the test's own under the temp base; the one thing it ever deletes is that folder.
enum CutTurnSandbox {
  static func make() throws -> String {
    let p = (TestTemp.base as NSString).appendingPathComponent("talos-cutreap-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
    return try TestTemp.real(p)
  }
  static func remove(_ p: String) {
    guard p.contains("/talos-cutreap-") else { return }
    try? FileManager.default.removeItem(atPath: p)
  }
}
