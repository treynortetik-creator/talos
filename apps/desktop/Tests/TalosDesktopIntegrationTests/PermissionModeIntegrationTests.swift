import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The permission mode: the picker's change and the agent's request, each against a real start (real pty, the fake claude, which dumps
/// its argv, `FAKE_ARGV_DUMP`).
@Suite("Permission mode (real pty)", .serialized)
struct PermissionModeIntegrationTests {
  private func rig(_ args: [String], scenario: String = "idle.sh", timings: Supervisor.Timings? = nil) throws -> (Rig, String) {
    let dump = TestTemp.base + "/talos-d1-\("pmargv")-\(UUID().uuidString.prefix(8))"
    let r = try Rig(.direct, scenario: scenario, env: ["FAKE_ARGV_DUMP": dump], timings: timings) { $0.args = args }
    return (r, dump)
  }

  private func cleanup(_ dump: String) { for n in 1...3 { try? FileManager.default.removeItem(atPath: "\(dump).\(n)") } }

  private func runningFirstStart(_ r: Rig) {
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
  }

  private func writeRequest(_ r: Rig, _ mode: String, id: String, ageMs: Double = 0) throws {
    let ts = Int(r.clock.wallMs() - ageMs)
    try #"{"v":1,"action":"set_permission_mode","mode":"\#(mode)","control_id":"\#(id)","ts":\#(ts)}"#.write(
      toFile: r.talosHome + "/" + PermissionModeRequest.fileName, atomically: true, encoding: .utf8)
  }

  private func requestIsThere(_ r: Rig) -> Bool { FileManager.default.fileExists(atPath: r.talosHome + "/" + PermissionModeRequest.fileName) }

  /// A saved Bypass is not what thread sessions are held to while Main waits at the development-channel dialog of its new start (nor
  /// in the stop before it): only once Main runs in it.
  @Test func threadSessionsAreNotGivenASavedBypassWhileTheNewStartWaitsAtTheDialog() throws {
    let (r, dump) = try rig(["--permission-mode", "default", "--dangerously-load-development-channels", "server:talos-app"], scenario: "dev-dialog.sh")
    defer { r.teardown(); cleanup(dump) }
    try coldStartConfirmed(r)
    let old = ["--permission-mode", "default", "--dangerously-load-development-channels", "server:talos-app"]
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.runningArgs == old }, "\(r.sup.status.runningArgs as Any)")
    r.sup.changePermissionMode(.bypass, restart: true)
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.needsYou == .confirmColdStart }, "the changed launch waits for the owner: \(r.phase())")
    let saved = r.config.args
    #expect(PermissionModeSetting.read(saved) == .mode(.bypass))
    let running = r.sup.status.runningArgs
    #expect(running == old, "while it waits, Main still counts as running with the old arguments")
    #expect(LaunchPending.holdsThreads(saved: saved, running: running, confirmedSaved: r.sup.savedLaunchIsConfirmed(r.config, claude: Rig.fixtures + "/claude")))
    #expect(!r.sup.savedLaunchIsConfirmed(r.config, claude: Rig.fixtures + "/claude"), "the changed launch is not the one the owner confirmed")
    #expect(MainArgs.bypassFlag(LaunchPending.argsForThreads(saved: saved, running: running, pending: true)) == nil, "no bypass flag for a thread session")
    #expect(r.wait(15) { r.screenContains(DialogMatcher.Strings.devTitle) })
    r.humanEnter()
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) && r.sup.status.runningArgs == saved }, "confirmed: now held to the new ones")
  }

  /// What the agent's list says about this start: `busy` (a turn runs) or `idle`, as `claude agents --json` reports it.
  private func setActivity(_ r: Rig, _ status: String) throws {
    try writeAgentStatus(r, pid: try #require(r.sup.status.childPid), status)
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity == status }, "the list says \(status): \(r.sup.status.agentActivity as Any)")
  }

  /// Running, nothing in the background (the real process list holds the fake agent's own `sleep`) and idle in the agent list.
  private func quiet(_ r: Rig) throws {
    r.sup.useProcessTable { [] }
    try setActivity(r, "idle")
  }

  private func settle(_ r: Rig) {
    for _ in 0..<5 { r.sup.tickNow() }
    r.sup.drain()
  }

  private func waitsFor(_ r: Rig, restarts n: Int) -> Bool {
    r.wait(30) { r.sup.tickNow(); return r.starts.count >= n && isRunning(r.phase()) }
  }

  /// R1-1: the last agent list said idle, then a turn began and no new list has been read when the request lands. The old status is
  /// not evidence about the turn: nothing restarts until lists asked for AFTER the save say quiet, two in a row. Lists are read only
  /// when the test moves the clock a long way, so each one here is counted.
  @Test func aTurnThatBeganAfterTheLastListIsNotCutAndTwoFreshLooksAreNeeded() throws {
    var t = Rig.defaultTimings()
    t.agentsPoll = 3600  // after the first list, only a jump of the clock makes another
    let (r, dump) = try rig(["--permission-mode", "default"], timings: t)
    defer { r.teardown(); cleanup(dump) }
    runningFirstStart(r)
    r.clock.advance(3601)  // a list is read now, whatever the first one's timing was
    r.sup.useProcessTable { [] }
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity == "idle" }, "the list says idle")
    try writeAgentStatus(r, pid: try #require(r.sup.status.childPid), "busy")  // a turn begins; nothing has looked yet
    try writeRequest(r, "auto", id: "w11")
    r.sup.tickNow()
    #expect(r.wait(10) { r.config.args == ["--permission-mode", "auto"] })
    settle(r)
    #expect(r.starts.count == 1, "the status still says idle, but it is older than the request: \(r.starts)")
    // the list is read again: it says busy, so the turn is seen and still not cut
    r.clock.advance(3601)
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity == "busy" }, "\(r.sup.status.agentActivity as Any)")
    settle(r)
    #expect(r.starts.count == 1)
    // the turn ends: ONE fresh quiet list is not enough, a second one is
    try writeAgentStatus(r, pid: try #require(r.sup.status.childPid), "idle")
    r.clock.advance(3601)
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity == "idle" })
    settle(r)
    #expect(r.starts.count == 1, "one quiet look: \(r.starts), audit: \(r.audit)")
    r.clock.advance(3601)
    #expect(waitsFor(r, restarts: 2), "two quiet looks in a row: \(r.starts), audit: \(r.audit)")
    settle(r)
    #expect(r.starts.count == 2)
  }

  @Test func theLockRefusesTheRequestAndNothingChanges() throws {
    let (r, dump) = try rig(["--dangerously-skip-permissions"])
    defer { r.teardown(); cleanup(dump) }
    try #"{"v":1,"settings_lock":true}"#.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    runningFirstStart(r)
    try writeRequest(r, "ask", id: "pm2")
    r.sup.tickNow()
    r.sup.drain()
    #expect(!requestIsThere(r))
    #expect(r.config.args == ["--dangerously-skip-permissions"], "unchanged: \(r.config.args)")
    #expect(r.starts.count == 1)
    #expect(r.audit.contains("permission_mode_request_refused why=locked"), "audit: \(r.audit)")
  }
}

/// The app was quit and opened again: the agent kept running (by design) with the old command. The picker's restart must end that
/// process and start the saved command with the same conversation.
@Suite("Permission mode after the app is reopened (tmux)", .serialized, .enabled(if: Rig.hasTmux))
struct PermissionModeReattachTests {
  @Test func theRestartEndsTheOldProcessAndStartsWithTheNewFlagAndTheSameConversation() throws {
    let dump = TestTemp.base + "/talos-d1-\("pmreattach")-\(UUID().uuidString.prefix(8))"
    let r = try Rig(.tmux, scenario: "dev-dialog.sh", env: ["FAKE_ARGV_DUMP": dump], session: DesktopConfig.Session(id: Rig.sessionId))
    defer {
      r.teardown()
      for n in 1...3 { try? FileManager.default.removeItem(atPath: "\(dump).\(n)") }
    }
    try coldStartConfirmed(r)
    let old = try #require(r.sup.status.childPid)
    r.sup.detach()  // the app quits; the agent stays up
    r.sup.drain()
    #expect(ProcessInspect.alive(old))
    let s2 = r.makeSupervisor()  // the app is opened again
    s2.startTicking()
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(10) { s2.status.startKind == .attached && s2.status.phase == .running }, "\(s2.status.phase)")
    #expect(r.starts.count == 1, "reattached, not restarted")

    // the owner saves a mode without restarting: said, not silent
    s2.changePermissionMode(.ask, restart: false)
    #expect(r.wait(10) { s2.tickNow(); return s2.status.launchPending }, "pending")
    #expect(ProcessInspect.alive(old), "saving alone leaves the old process")

    // "Restart to apply"
    s2.restartCold()
    #expect(r.wait(30) { s2.tickNow(); return r.starts.count == 2 }, "second start: \(r.starts), audit: \(r.audit)")
    #expect(r.wait(10) { !ProcessInspect.alive(old) }, "the old claude process is gone")
    let a = ((try? String(contentsOfFile: "\(dump).2", encoding: .utf8)) ?? "").split(separator: "\n").map { String($0.dropFirst().dropLast()) }
    #expect(a.contains("--permission-mode") && a.contains("default") && !a.contains("--dangerously-skip-permissions"), "\(a)")
    #expect(a.last == "--resume=\(Rig.sessionId)", "the same conversation: \(a)")
    // the new start waits at the development-channel dialog: Main still counts as running with the old arguments (thread sessions are
    // held to those), and the banner is gone because the agent is being started onto the saved command
    let orig = ["--dangerously-skip-permissions", "--dangerously-load-development-channels", "server:talos-app"]
    #expect(r.wait(20) { s2.tickNow(); return s2.status.needsYou == .confirmColdStart }, "the changed launch waits for the owner: \(s2.status.phase)")
    #expect(s2.status.runningArgs == orig, "\(s2.status.runningArgs as Any)")
    #expect(!s2.status.launchPending)
    #expect(r.wait(15) { r.screenContains(DialogMatcher.Strings.devTitle) })
    r.humanEnter()
    #expect(r.wait(20) { s2.tickNow(); return isRunning(s2.status.phase) && s2.status.runningArgs == r.config.args }, "confirmed: \(s2.status.runningArgs as Any)")
    #expect(PermissionModeSetting.read(r.config.args) == .mode(.ask))
    s2.detach()
  }
}

/// The agent list's entry for this start, rewritten: `busy` (a turn runs) or `idle`, as `claude agents --json` reports it.
fileprivate func writeAgentStatus(_ r: Rig, pid: Int32, _ status: String) throws {
  let path = r.agentsDir + "/\(pid).json"
  var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
  o["status"] = status
  try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: path))
}
