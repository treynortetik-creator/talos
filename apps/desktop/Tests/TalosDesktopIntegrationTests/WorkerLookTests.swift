import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The repair look: a thread's own session runs in its tmux pane, but workers.json says it does not (parked or failed, no pane pid), so the hub
/// refuses its hello for ever. The look takes the pane back when, and only when, it is verified to be that thread's own launch; it starts
/// nothing and stops nothing. Real private tmux (`talos-test-…`, never `-L talos`) and the fake claude.
private let scenario = "review-worker.sh"

/// The real process probe, except for what a test says about one pid: the environment it shows, or that it does not lead its own group.
/// Apple's own binaries (/bin/bash, which runs the fake claude) show no environment to another process, where a real claude is a native
/// program whose environment shows; the nonce a launch gives its pane is therefore told to the probe, as the kernel would show it.
private final class PaneProbe: SystemProbe, @unchecked Sendable {
  private let real = LiveSystem()
  private let lock = NSLock()
  private var envs: [Int32: [String: String]] = [:]
  private var leaderless: Int32?
  private var groups: [Int32: [ProcessSnapshot]] = [:]
  /// What the group of `pgid` shows (nil: the real group).
  func group(_ members: [ProcessSnapshot], of pgid: Int32) { lock.withLock { groups[pgid] = members } }
  func groupSnapshots(_ pgid: Int32) -> [ProcessSnapshot]? { lock.withLock { groups[pgid] } ?? real.groupSnapshots(pgid) }
  func shows(_ env: [String: String], of pid: Int32) { lock.withLock { envs[pid] = env } }
  func notLeading(_ pid: Int32) { lock.withLock { leaderless = pid } }
  func snapshot(_ p: Int32) -> ProcessSnapshot? {
    guard var s = real.snapshot(p) else { return nil }
    lock.withLock {
      if let e = envs[p] { s.env = e }
      if p == leaderless { s.pgid = 1 }
    }
    return s
  }
  func psInfo(_ pid: Int32) -> PsInfo? { real.psInfo(pid) }
  func readFile(_ path: String) -> Data? { real.readFile(path) }
  func modifiedAt(_ path: String) -> Double? { real.modifiedAt(path) }
  func isExecutable(_ path: String) -> Bool { real.isExecutable(path) }
  func agents(claude: String, env: [String: String]) -> [AgentEntry]? { real.agents(claude: claude, env: env) }
  func cliVersion(claude: String, env: [String: String]) -> String? { real.cliVersion(claude: claude, env: env) }
  func loginShellEnv() -> [String: String]? { real.loginShellEnv() }
  func post(command: [String], thread: String, text: String, env: [String: String]) -> Bool {
    real.post(command: command, thread: thread, text: text, env: env)
  }
  func send(_ request: URLRequest) -> PostOutcome { real.send(request) }
}

/// A live worker the app left behind: its pid, the launch nonce and session id, and the probe that shows the pane's environment.
private struct LeftBehind {
  var pid: Int32
  var nonce: String
  var session: String
  var probe: PaneProbe
}

extension WorkerRig {
  var lookAuditPath: String { root + "/audit.log" }
  var audited: String { (try? String(contentsOfFile: lookAuditPath, encoding: .utf8)) ?? "" }
  var nonceFile: String { talosHome + "/workers/trip/nonce" }

  /// The copy that comes back: its audit log is on, and (with `tmux`) tmux is the fault shim.
  @discardableResult
  func restartedCopy(idle: Double? = nil, tmux: String? = nil, busyWindow: Double = 0.5, probe: SystemProbe? = nil) -> WorkerManager {
    let m = manager(idle: idle, tmux: tmux, busyWindow: busyWindow, probe: probe)
    // a tmux call is a real process: beside the other suites a `list-panes` has outlasted the product's 10 s, and a look that could not
    // read the table then waits for the start's own look (look=start), a path that is right but is not what these tests are about
    m.tune { $0.auditLogPath = lookAuditPath; $0.callTimeout *= waitScale }
    return m
  }

  /// The file says `state` for the thread, whatever it ran: no pane pid, its clocks two hours old, an `owner` stop when asked.
  fileprivate func fileSays(_ state: String, ownerStop: Bool = false) throws {
    var f = try #require(fileOnDisk)
    let old = ISOTime.string(Date().timeIntervalSince1970 - 7200)
    f.threads["trip"]?.state = state
    f.threads["trip"]?.pane_pid = 0
    f.threads["trip"]?.last_active_at = old
    f.threads["trip"]?.last_turn_at = old
    f.threads["trip"]?.parked_at = old
    f.threads["trip"]?.stopped_why = ownerStop ? "owner" : (state == "parked" ? "idle" : nil)
    if state == "failed" {
      f.threads["trip"]?.error = .init(code: "start_failed", detail: "the session never connected to Talos", at: old, axis: nil)
    }
    try f.encoded().write(to: URL(fileURLWithPath: talosHome + "/workers.json"))
  }

  /// A live worker (one pointer typed), the app gone, tmux and the worker staying.
  fileprivate func liveThenGone() throws -> LeftBehind {
    let pid = try liveWorkerThenAppGone(pointerTyped: true)
    let nonce = try String(contentsOfFile: nonceFile, encoding: .utf8)
    let session = try #require(fileOnDisk?.threads["trip"]?.session_id)
    let probe = PaneProbe()
    probe.shows(["TALOS_APP_WORKER_NONCE": nonce], of: pid)
    return LeftBehind(pid: pid, nonce: nonce, session: session, probe: probe)
  }

  /// The worker's tmux server gone, and with it every process of its group: nothing runs in `t-trip`.
  func endTheServer(_ pid: Int32) {
    _ = tmuxCmd(["kill-server"])
    _ = wait(5) { !ProcessInspect.groupAlive(pid) }
    if ProcessInspect.groupAlive(pid) { kill(-pid, SIGKILL) }
  }

  /// A pane of the thread's session name that this test made by hand: `args` is its command line after `bash <script>`. The nonce file
  /// is written as given (nil: none). The pane stays up until the test's server ends.
  func handPane(args: [String], fileNonce: String?) throws -> Int32 {
    let script = root + "/hand-pane.sh"
    try "#!/bin/bash\n/bin/sleep 120\n".write(toFile: script, atomically: true, encoding: .utf8)
    chmod(script, 0o755)
    try FileManager.default.createDirectory(atPath: talosHome + "/workers/trip", withIntermediateDirectories: true)
    if let fileNonce { try fileNonce.write(toFile: nonceFile, atomically: true, encoding: .utf8) } else { unlink(nonceFile) }
    let made = tmuxCmd(["new-session", "-d", "-s", "t-trip", "--", "/bin/bash", script] + args)
    #expect(made.ok, "\(made.err)")
    let out = tmuxCmd(["display-message", "-p", "-t", "=t-trip:", "#{pane_pid}"])
    return try #require(Int32(out.out.trimmingCharacters(in: .whitespacesAndNewlines)))
  }
}

@Suite("A thread session the record does not show: the look", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerLookTests {
  /// A live worker, the app gone, the file saying `state`, and the copy that comes back with a fault shim whose first `has-session` fails:
  /// the startup look gets no answer, so what happens next is the wake's or the nudge's doing alone.
  private func parkedWithWorker(_ r: WorkerRig, as state: String = "parked", ownerStop: Bool = false) throws -> LeftBehind {
    let w = try r.liveThenGone()
    try r.fileSays(state, ownerStop: ownerStop)
    r.restartedCopy(idle: 30, tmux: try r.faultShim(), probe: w.probe)
    try r.fault("has-session")
    return w
  }

  private func tickUntil(_ r: WorkerRig, _ seconds: Double = 30, _ cond: () -> Bool) -> Bool {
    r.wait(seconds) {
      r.mgr.tickOnce()
      return cond()
    }
  }

  private func quiet(_ r: WorkerRig, ticks: Int = 8) {
    for _ in 0..<ticks {
      r.mgr.tickOnce()
      usleep(150_000)
    }
  }

  // MARK: case 1: the ordinary wake

  /// FIRST: parked, no pane pid, the genuine worker alive in `t-trip`, an ordinary message arrives. The supervisor takes the original pane,
  /// publishes its pid, stops nothing, starts nothing, and types the pointer exactly once.
  @Test func aPointerWakeForAParkedThreadWithItsWorkerAliveTakesThePaneAndTypesOnce() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try parkedWithWorker(r)
    try r.wake("trip")
    r.firstTick()
    #expect(tickUntil(r) { r.typedLines.count == 2 }, "the pointer was not typed: \(r.why("trip")) typed \(r.typedLines) audit: \(r.audited)")
    quiet(r)
    #expect(r.typedLines.count == 2, "typed more than once: \(r.typedLines)")
    #expect(r.up("trip"), "\(r.why("trip"))")
    #expect(r.entry("trip")?.pane_pid == was.pid)
    #expect(r.fileOnDisk?.threads["trip"]?.pane_pid == was.pid, "the pid is not in workers.json for the hub")
    #expect(r.mgr.ownedGroups.contains(was.pid))
    #expect(ProcessInspect.groupAlive(was.pid), "the genuine worker was stopped")
    #expect(r.starts.count == 1, "a new session was started: \(r.starts)")
    #expect(try String(contentsOfFile: r.nonceFile, encoding: .utf8) == was.nonce, "the launch nonce changed")
    #expect(r.entry("trip")?.session_id == was.session)
    #expect(!r.audited.contains("worker_stray_stopped"), "\(r.audited)")
    #expect(!r.audited.contains("worker_start "), "\(r.audited)")
    // The wake's own look. Only when tmux timed out on it (the held start's audit line says `timed_out=true`, before the start's look) may the
    // start's look on a later tick take the pane instead; a wake that never looked would show look=start with no timeout, and fails here.
    let repaired = "worker_pane_repaired thread=trip pid=\(was.pid) from=parked look="
    let timedOut = r.audited.range(of: "worker_start_held thread=trip reason=tmux_session_unreadable").flatMap { held in
      r.audited[held.lowerBound...].prefix(while: { $0 != "\n" }).contains("timed_out=true") ? held : nil
    }
    let startLook = r.audited.range(of: repaired + "start")
    #expect(
      r.audited.contains(repaired + "wake") || (timedOut != nil && startLook != nil && timedOut!.lowerBound < startLook!.lowerBound),
      "\(r.audited)")
  }

  // MARK: case 2: startup

  /// The same at startup with no wake: after the first tick the entry is live with the pane's pid, active as of now (its clocks in the file are
  /// two hours old and the idle limit is 30 s: seeded from them the next tick would park it).
  @Test func atStartupAParkedEntryWithItsWorkerAliveIsLiveAfterTheFirstTick() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    try r.fileSays("parked")
    r.restartedCopy(idle: 30, probe: was.probe)
    r.firstTick()
    #expect(r.up("trip"), "\(r.why("trip"))")
    #expect(r.entry("trip")?.pane_pid == was.pid)
    #expect(r.fileOnDisk?.threads["trip"]?.pane_pid == was.pid)
    #expect(r.audited.contains("worker_pane_repaired thread=trip pid=\(was.pid) from=parked look=adopt"), "\(r.audited)")
    let active = try #require(r.entry("trip")?.last_active_at.flatMap(ISOTime.parse))
    #expect(Date().timeIntervalSince1970 - active < 60, "the clock is the entry's old one")
    quiet(r)
    #expect(r.up("trip"), "parked for idle at once: \(r.why("trip"))")
    #expect(ProcessInspect.groupAlive(was.pid))
    #expect(r.starts.count == 1)
    #expect(r.typedLines.count == 1, "no message came: nothing is typed")
  }

  // MARK: case 3: failed

  @Test func aFailedEntryWithItsWorkerAliveIsRepairedAndItsErrorIsGone() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    try r.fileSays("failed")
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    #expect(r.up("trip"), "\(r.why("trip"))")
    #expect(r.entry("trip")?.pane_pid == was.pid)
    #expect(r.entry("trip")?.error == nil)
    #expect(r.audited.contains("worker_pane_repaired thread=trip pid=\(was.pid) from=failed look=adopt"), "\(r.audited)")
  }

  @Test func aPointerForAFailedEntryWithItsWorkerAliveIsOwedAndTypedOnce() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try parkedWithWorker(r, as: "failed")
    try r.wake("trip")
    r.firstTick()
    #expect(tickUntil(r) { r.typedLines.count == 2 }, "the pointer was dropped: \(r.why("trip")) \(r.audited)")
    quiet(r)
    #expect(r.typedLines.count == 2, "typed more than once: \(r.typedLines)")
    #expect(r.entry("trip")?.pane_pid == was.pid)
    #expect(r.starts.count == 1)
    #expect(r.audited.contains("from=failed look=wake"), "\(r.audited)")
  }

  @Test func aPointerForAFailedEntryWithNoPaneIsDroppedAndNothingIsStarted() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    r.endTheServer(was.pid)
    try r.fileSays("failed")
    r.restartedCopy(probe: was.probe)
    try r.wake("trip")
    r.firstTick()
    quiet(r)
    #expect(r.state("trip") == "failed", "\(r.why("trip"))")
    #expect(r.starts.count == 1, "a session was started: \(r.starts)")
    #expect(r.typedLines.count == 1)
    #expect(!r.audited.contains("worker_pane_repair"), "a look that finds no pane says nothing: \(r.audited)")
  }

  // MARK: case 4: nothing to repair

  @Test func aGoneSessionAndADeadPaneAreNotRepairedAndNotAudited() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    r.endTheServer(was.pid)
    try r.fileSays("parked")
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    #expect(r.state("trip") == "parked")
    // a dead pane (the tmux conf keeps it): the nonce is on disk and the command line is the thread's, but nothing runs
    try "n-1".write(toFile: r.nonceFile, atomically: true, encoding: .utf8)
    #expect(r.tmuxCmd(["new-session", "-d", "-s", "t-trip", "--", "/usr/bin/true"]).ok)
    #expect(r.wait(5) { r.tmuxCmd(["display-message", "-p", "-t", "=t-trip:", "#{pane_dead}"]).out.contains("1") }, "the pane did not end")
    try r.fileSays("parked")
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    quiet(r, ticks: 3)
    #expect(r.state("trip") == "parked", "\(r.why("trip"))")
    #expect(!r.audited.contains("worker_pane_repair"), "\(r.audited)")
  }

  @Test func aPaneStateThatCannotBeReadIsNotRepairedAndNotAudited() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    try r.fileSays("parked")
    r.restartedCopy(tmux: try r.faultShim(), probe: was.probe)
    try r.fault("display-message", "hold")
    r.firstTick()
    quiet(r, ticks: 3)
    #expect(r.state("trip") == "parked", "\(r.why("trip"))")
    #expect(ProcessInspect.groupAlive(was.pid))
    #expect(!r.audited.contains("worker_pane_repair"), "\(r.audited)")
    r.clearFault("display-message")
  }

  // MARK: case 5 and 10: a pane of the same name that is not this thread's worker

  /// One thing about the pane is wrong; every other part of it is the thread's own. Refused with the audit line, the pane never touched.
  /// `env`: what the probe shows of the pane's environment (nil: the right nonce).
  private func refused(
    _ why: String, args: [String] = ["--name", "talos-trip"], env: [String: String]? = nil, fileNonce: String? = "n-1", leader: Bool = true,
    sourceLocation: SourceLocation = #_sourceLocation
  ) throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    r.endTheServer(was.pid)
    let hand = try r.handPane(args: args, fileNonce: fileNonce)
    let probe = PaneProbe()
    probe.shows(env ?? ["TALOS_APP_WORKER_NONCE": "n-1"], of: hand)
    if !leader { probe.notLeading(hand) }
    try r.fileSays("parked")
    r.restartedCopy(probe: probe)
    r.firstTick()
    #expect(r.state("trip") == "parked", "\(r.why("trip"))", sourceLocation: sourceLocation)
    #expect(r.entry("trip")?.pane_pid == 0, sourceLocation: sourceLocation)
    #expect(r.audited.contains("worker_pane_repair_refused thread=trip why=\(why) look=adopt"), "\(r.audited)", sourceLocation: sourceLocation)
    #expect(!r.audited.contains("worker_pane_repaired"), sourceLocation: sourceLocation)
    #expect(ProcessInspect.groupAlive(hand), "a pane the look did not verify was signalled", sourceLocation: sourceLocation)
  }

  @Test func aPaneWithAnotherThreadsNameIsRefusedByItsCommandLine() throws {
    try refused("the pane's command line is not this thread's worker", args: ["--name", "talos-other"])
  }

  @Test func aPaneWithMainsCommandLineIsRefusedByItsCommandLine() throws {
    try refused("the pane's command line is not this thread's worker", args: ["--name", "talos-trip", "--channels", "x"])
  }

  @Test func aPaneWithAnotherSessionIdIsRefused() throws {
    try refused("the session id differs", args: ["--name", "talos-trip", "--session-id", "00000000-0000-4000-8000-000000000000"])
  }

  /// Anything can carry `--name talos-trip` on its command line: with another nonce, or none, in its environment the pane is not this launch.
  @Test func aPaneThatCarriesTheNameButNotTheNonceIsRefused() throws {
    try refused("the pane is not this thread’s launch", env: ["TALOS_APP_WORKER_NONCE": "n-2"])
    try refused("the pane is not this thread’s launch", env: ["PATH": "/usr/bin"])
  }

  @Test func aPaneThatDoesNotLeadItsOwnGroupIsRefused() throws {
    try refused("the pane is not this thread’s launch", leader: false)
  }

  /// With no nonce file on disk the command line alone proves nothing: refused, and said.
  @Test func aPaneWithNoNonceFileIsRefusedWhateverItsCommandLineSays() throws {
    try refused("no nonce is recorded for this thread’s last launch", fileNonce: nil)
  }

  /// The old behaviour follows a refusal: a start finds the name held by something that is not this thread's worker and says so.
  @Test func afterARefusalAStartStillFailsAlreadyRunningAndLeavesThePaneAlone() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    r.endTheServer(was.pid)
    let hand = try r.handPane(args: ["--name", "talos-other"], fileNonce: "n-1")
    try r.fileSays("parked")
    r.restartedCopy()
    try r.wake("trip")
    r.firstTick()
    #expect(r.state("trip") == "failed", "\(r.why("trip"))")
    #expect((r.entry("trip")?.error?.detail ?? "").contains("already running"), "\(String(describing: r.entry("trip")?.error))")
    #expect(ProcessInspect.groupAlive(hand))
    #expect(r.starts.count == 1)
    #expect(r.audited.components(separatedBy: "look=wake").count == 2, "one wake, one refusal line: \(r.audited)")
    #expect(!r.audited.contains("look=start"), "the start looked again after the wake had: \(r.audited)")
  }

  // MARK: cases 6 and 7: an owner's stop, and off

  @Test func anOwnersStopIsNeverRepairedEvenWithALivePane() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    try r.fileSays("parked", ownerStop: true)
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    quiet(r, ticks: 3)
    #expect(r.state("trip") == "parked", "\(r.why("trip"))")
    #expect(r.entry("trip")?.pane_pid == 0)
    #expect(ProcessInspect.groupAlive(was.pid))
    #expect(!r.audited.contains("worker_pane_repair"), "\(r.audited)")
  }

  @Test func anOffEntryIsNotRepaired() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    try r.fileSays("off")
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    try "{\"v\":1}\n".write(toFile: r.talosHome + "/workers/trip/look", atomically: true, encoding: .utf8)
    quiet(r, ticks: 3)
    #expect(r.state("trip") == "off", "\(r.why("trip"))")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/look"), "the nudge file was left")
    #expect(ProcessInspect.groupAlive(was.pid))
    #expect(!r.audited.contains("worker_pane_repair"), "\(r.audited)")
  }

  // MARK: case 8: the nudge

  @Test func theHubsNudgeRepairsARepairableEntryAndTheFileIsTaken() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try parkedWithWorker(r)
    r.firstTick()
    #expect(r.state("trip") == "parked", "the startup look had an answer: \(r.why("trip"))")
    let look = r.talosHome + "/workers/trip/look"
    try "{\"v\":1}\n".write(toFile: look, atomically: true, encoding: .utf8)
    r.mgr.tickOnce()
    #expect(r.up("trip"), "\(r.why("trip")) \(r.audited)")
    #expect(r.entry("trip")?.pane_pid == was.pid)
    #expect(r.fileOnDisk?.threads["trip"]?.pane_pid == was.pid)
    #expect(!FileManager.default.fileExists(atPath: look), "the nudge file was left")
    #expect(r.audited.contains("worker_pane_repaired thread=trip pid=\(was.pid) from=parked look=nudge"), "\(r.audited)")
    #expect(r.starts.count == 1)
    #expect(r.typedLines.count == 1, "a nudge types nothing")
  }

  @Test func theNudgeChangesNothingForAnOwnersStopAndForAPaneThatIsNotTheThreadsAndStillGoes() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    // an owner's stop
    let was = try parkedWithWorker(r, ownerStop: true)
    r.firstTick()
    let look = r.talosHome + "/workers/trip/look"
    try "{\"v\":1}\n".write(toFile: look, atomically: true, encoding: .utf8)
    r.mgr.tickOnce()
    #expect(r.state("trip") == "parked" && r.entry("trip")?.pane_pid == 0, "\(r.why("trip"))")
    #expect(!FileManager.default.fileExists(atPath: look))
    #expect(ProcessInspect.groupAlive(was.pid))
    #expect(!r.audited.contains("worker_pane_repair"), "\(r.audited)")
    // a pane that is not the thread's: refused, the file still goes
    r.endTheServer(was.pid)
    let hand = try r.handPane(args: ["--name", "talos-other"], fileNonce: "n-1")
    try r.fileSays("parked")
    let m = r.restartedCopy(tmux: try r.faultShim())
    try r.fault("has-session")
    r.firstTick(m)
    try "{\"v\":1}\n".write(toFile: look, atomically: true, encoding: .utf8)
    m.tickOnce()
    #expect(r.state("trip") == "parked" && r.entry("trip")?.pane_pid == 0, "\(r.why("trip"))")
    #expect(!FileManager.default.fileExists(atPath: look), "the nudge file was left")
    #expect(r.audited.contains("look=nudge"), "\(r.audited)")
    #expect(ProcessInspect.groupAlive(hand))
  }

  // MARK: the environment of the pane's group

  /// The kernel shows nothing of the leader's environment, but a process of the same group holds the nonce: the group is read through the probe.
  @Test func aLeaderThatShowsNoEnvironmentWhileAGroupMemberHoldsTheNonceIsRepaired() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    was.probe.shows([:], of: was.pid)
    let member = ProcessSnapshot(pid: 99_999, ppid: was.pid, pgid: was.pid, startTime: 1, argv: ["tool"], env: ["TALOS_APP_WORKER_NONCE": was.nonce])
    was.probe.group([member], of: was.pid)
    try r.fileSays("parked")
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    #expect(r.up("trip"), "\(r.why("trip")) \(r.audited)")
    #expect(r.audited.contains("worker_pane_repaired thread=trip pid=\(was.pid) from=parked look=adopt"), "\(r.audited)")
  }

  @Test func aPaneWhoseGroupShowsNoEnvironmentAtAllIsRefusedAsUnreadableNotAsAnotherLaunch() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try r.liveThenGone()
    was.probe.shows([:], of: was.pid)
    was.probe.group([], of: was.pid)
    try r.fileSays("parked")
    r.restartedCopy(probe: was.probe)
    r.firstTick()
    #expect(r.state("trip") == "parked", "\(r.why("trip"))")
    #expect(r.audited.contains("worker_pane_repair_refused thread=trip why=the pane's environment cannot be read look=adopt"), "\(r.audited)")
    #expect(ProcessInspect.groupAlive(was.pid))
  }

  // MARK: one session per folder, a held start, a nudge for a thread that may not be touched

  /// Another thread's live session works in the same folder: the pane is not taken (two sessions would end up live in one folder).
  @Test func aSecondThreadLiveInTheSameFolderRefusesTheLook() throws {
    let r = try WorkerRig(threads: ["trip", "other"], scenario: scenario)
    defer { r.teardown() }
    let shared = r.root + "/home/shared"
    try FileManager.default.createDirectory(atPath: shared, withIntermediateDirectories: true)
    try r.writeConfig(maxLive: 3, threads: [("trip", shared), ("other", shared)])
    let was = try parkedWithWorker(r)
    r.firstTick()
    try r.wake("other")
    #expect(tickUntil(r) { r.up("other") }, "\(r.why("other"))")
    let look = r.talosHome + "/workers/trip/look"
    try "{\"v\":1}\n".write(toFile: look, atomically: true, encoding: .utf8)
    r.mgr.tickOnce()
    #expect(r.state("trip") == "parked" && r.entry("trip")?.pane_pid == 0, "\(r.why("trip"))")
    #expect(r.audited.contains("worker_pane_repair_refused thread=trip why=the session of other works in this folder look=nudge"), "\(r.audited)")
    #expect(ProcessInspect.groupAlive(was.pid))
  }

  /// A start held for a free slot is retried when a slot frees: the pane that came back meanwhile is taken at the top of that retry, so no cap
  /// victim is stopped for a start that never happens, and the held start is gone (no start follows).
  @Test func aHeldStartRetriedWhileThePaneIsRepairableTakesThePaneAndStopsNoVictimForIt() throws {
    let r = try WorkerRig(threads: ["trip", "other"], maxLive: 1, scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "other"])
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    defer { r.teardown() }
    let was = try r.liveThenGone()
    r.endTheServer(was.pid)
    try r.fileSays("parked")
    let probe = PaneProbe()
    r.restartedCopy(busyWindow: 2.5, probe: probe)
    r.firstTick()
    try r.wake("other")
    #expect(tickUntil(r) { r.state("other") == "busy" }, "\(r.why("other"))")
    try r.wake("trip")
    quiet(r, ticks: 3)
    #expect(r.state("trip") == "parked", "the start was not held: \(r.why("trip"))")
    let startsBefore = r.starts.count
    // the pane comes back while the start is held, and the other session's turn ends: a slot is free for a victim
    let hand = try r.handPane(args: ["--name", "talos-trip"], fileNonce: "n-1")
    probe.shows(["TALOS_APP_WORKER_NONCE": "n-1"], of: hand)
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: Data())
    #expect(tickUntil(r, 40) { r.up("trip") }, "\(r.why("trip")) \(r.audited)")
    #expect(r.entry("trip")?.pane_pid == hand)
    #expect(r.audited.contains("worker_pane_repaired thread=trip pid=\(hand) from=parked look=start"), "\(r.audited)")
    // one tick: a victim stopped for the start is parked at once; the cap's own park (the repaired session is the one over the limit) only begins
    #expect(r.state("other") != "parked", "a victim was stopped for a start that did not happen: \(r.why("other"))")
    quiet(r, ticks: 10)
    #expect(r.starts.count == startsBefore, "a start followed the repair: \(r.starts)")
    #expect(r.entry("trip")?.pane_pid == hand && ProcessInspect.groupAlive(hand), "the held start went on after the repair")
  }

  /// A nudge for a thread whose saved record cannot be read is taken and deleted all the same (it carries nothing), and nothing is looked at.
  @Test func aNudgeForAThreadWhoseRecordCannotBeReadIsStillDeleted() throws {
    let r = try WorkerRig(threads: ["trip", "garden", "taxes"], scenario: scenario)
    defer { r.teardown() }
    try WorkerUnreadableRecordsTests.write(r, WorkerUnreadableRecordsTests.threeThreads(r))
    r.restartedCopy()
    r.firstTick()
    let look = r.talosHome + "/workers/taxes/look"
    try FileManager.default.createDirectory(atPath: r.talosHome + "/workers/taxes", withIntermediateDirectories: true)
    try "{\"v\":1}\n".write(toFile: look, atomically: true, encoding: .utf8)
    r.mgr.tickOnce()
    #expect(!FileManager.default.fileExists(atPath: look), "the nudge file was left")
    #expect(!r.audited.contains("worker_pane_repair"), "\(r.audited)")
  }

  // MARK: a start never stops the pane the look can take

  /// A resume wake meets the same worker: the look takes it before `stopStrayWorker` could stop it.
  @Test func aResumeThatMeetsTheThreadsOwnWorkerTakesItInsteadOfStoppingIt() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let was = try parkedWithWorker(r)
    try r.wake("trip", action: "resume")
    r.firstTick()
    quiet(r)
    #expect(r.up("trip"), "\(r.why("trip"))")
    #expect(r.entry("trip")?.pane_pid == was.pid)
    #expect(ProcessInspect.groupAlive(was.pid), "the worker was stopped")
    #expect(r.starts.count == 1, "\(r.starts)")
    #expect(!r.audited.contains("worker_stray_stopped"), "\(r.audited)")
  }

  // MARK: the timeline lines

  @Test func aStartAndItsGoingLiveAreOnTheTimeline() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.restartedCopy()
    try r.wake("trip")
    r.firstTick()
    #expect(tickUntil(r) { r.up("trip") }, "\(r.why("trip"))")
    let pid = try #require(r.entry("trip")?.pane_pid)
    let sid = try #require(r.entry("trip")?.session_id)
    #expect(r.audited.contains("worker_start thread=trip pid=\(pid) session=\(sid) resume=no from=off to=starting"), "\(r.audited)")
    #expect(r.audited.contains("worker_live thread=trip pid=\(pid) from=starting to=live"), "\(r.audited)")
  }

  @Test func aStartThatNeverConnectsSaysSoOnTheTimeline() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NO_READY": "1"])
    defer { r.teardown() }
    let m = r.restartedCopy()
    m.tune { $0.readyTimeout = 0.5 }
    try r.wake("trip")
    r.firstTick()
    #expect(tickUntil(r, 20) { r.state("trip") == "failed" }, "\(r.why("trip"))")
    #expect(r.audited.contains("worker_not_ready thread=trip from=starting to=failed"), "\(r.audited)")
  }

  // MARK: a pointer taken while the entry is stopping

  /// The pointer is owed, nothing is started while the session is on its way out, and the session is started once it is parked.
  @Test func aPointerTakenWhileStoppingStartsTheSessionOnceItIsParked() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "trip"])
    r.env["FAKE_RV_SIGLOG"] = r.root + "/signals"
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    defer { r.teardown() }
    r.manager(busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.state("trip") == "busy" }, "\(r.why("trip"))")
    try r.wakeFile("trip", action: "park", reason: "governor")
    #expect(r.wait(5) { r.state("trip") == "stopping" }, "\(r.why("trip"))")
    try r.wake("trip", ids: ["m_01JBF3V7Q8K2M4N6P8R0S2T402"])
    #expect(r.wait(3) { r.fileOnDisk?.threads["trip"]?.pointer_owed_until != nil }, "the pointer is not owed: \(r.why("trip"))")
    #expect(r.starts.count == 1, "nothing starts on its way out")
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: Data())  // the turn ends
    #expect(r.wait(30) { r.starts.count == 2 }, "the session was not started after it was parked: \(r.why("trip"))")
    #expect(r.wait(30) { r.up("trip") }, "\(r.why("trip"))")
  }
}
