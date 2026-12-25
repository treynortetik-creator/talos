import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The host's judgments against a scripted tmux: nothing here starts a real tmux or an agent, so each case is fast and exact. What tmux
/// answers, and how long the host was willing to wait for it, is what is recorded.
@Suite("tmux host against a scripted tmux", .serialized)
struct TmuxUnknownUnitTests {
  final class Script: @unchecked Sendable {
    private let lock = NSLock()
    private var _calls: [(argv: [String], timeout: Double)] = []
    var reply: @Sendable ([String]) -> RunResult = { _ in Script.ok("") }
    var calls: [(argv: [String], timeout: Double)] { lock.withLock { _calls } }
    func record(_ argv: [String], _ timeout: Double) { lock.withLock { _calls.append((argv, timeout)) } }
    func count(_ word: String) -> Int { calls.filter { $0.argv.contains(word) }.count }
    static func ok(_ out: String) -> RunResult { RunResult(status: 0, stdout: Data(out.utf8), stderr: Data(), timedOut: false) }
    static func fail(_ err: String) -> RunResult { RunResult(status: 1, stdout: Data(), stderr: Data(err.utf8), timedOut: false) }
    static var timeout: RunResult { RunResult(status: 15, stdout: Data(), stderr: Data(), timedOut: true) }
  }

  private func host(_ script: Script) -> (TmuxPtyHost, String) {
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString.prefix(8))"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let h = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: "talos-test-\(getpid())-unit\(UInt32.random(in: 0..<UInt32.max))", configPath: "/dev/null"),
      launchDir: dir, baseEnv: [:], pollInterval: 60,
      runner: { argv, _, timeout in
        script.record(argv, timeout)
        return argv.first == "/bin/ps" ? ProcessRunner.run(argv, env: ["PATH": "/usr/bin:/bin"]) : script.reply(argv)
      },
      sendSignal: { _, _ in })
    h.boundedReadDeadline = 0.3  // per host: a bounded read gives up soon
    return (h, dir)
  }

  private func row(pid: Int32, dead: Bool = false) -> String { "\(dead ? 0 : pid)|\(dead ? 1 : 0)|||1700000000|1700000000|%1" }

  /// tmux with a live agent in pane %1.
  private func live(_ pid: Int32 = getpid()) -> Script {
    let s = Script()
    s.reply = { argv in
      if argv.contains("show-option") || argv.contains("show-options") { return Script.ok("%1") }
      if argv.contains("display-message") { return Script.ok(self.row(pid: pid)) }
      return Script.ok("")
    }
    return s
  }

  /// #1827 (B): the option names a pane that is gone (made again since), the session has one live pane: it is found, not "not running".
  @Test func aStalePaneOptionDoesNotMakeALiveSessionNotRunning() {
    let s = Script()
    s.reply = { argv in
      if argv.contains("show-option") || argv.contains("show-options") { return Script.ok("%1") }
      if argv.contains("list-panes") { return Script.ok("%7\n") }
      if argv.contains("display-message") {
        return argv.contains("%7") ? Script.ok(self.row(pid: getpid()).replacingOccurrences(of: "%1", with: "%7")) : Script.fail("can't find pane: %1")
      }
      return Script.ok("")
    }
    let (h, _) = host(s)
    #expect(h.attachState() == .running, "calls: \(s.calls.map(\.argv))")
    #expect(h.childPid == getpid())
  }

  private func launchFiles(_ dir: String) -> Int { ((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).count }

  // MARK: R1-1 the launch commands are three-valued

  @Test func restartNeverRespawnsALivePane() {
    let s = live()
    let (h, _) = host(s)
    h.recordChild(getpid())  // the live agent in %1 is the recorded one
    #expect(throws: PtyHostError.alreadyRunning) { try h.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(s.count("respawn-pane") == 0 && s.count("new-window") == 0 && s.count("new-session") == 0, "a launch was sent over a live pane")
  }

  @Test func aTimedOutLaunchCommandIsLaunchedUnknownNotAFailedStartAndKeepsItsFile() {
    for answer in [Script.timeout, Script.fail("no server running on /tmp/tmux-501/x")] {
      let s = Script()
      s.reply = { argv in
        if argv.contains("has-session") { return Script.fail("can't find session: agent") }
        if argv.contains("new-session") { return answer }
        return Script.ok("")
      }
      let (h, dir) = host(s)
      #expect(throws: PtyHostError.paneUnreadable(launched: true)) { try h.start(executable: "/bin/true", args: [], env: [:], cwd: "/") }
      #expect(launchFiles(dir) == 1, "the launch file was removed although the pane may not have read it")
    }
  }

  /// The dead pane's respawn ran or not, nobody can say: nothing is sent again.
  @Test func aTimedOutRespawnIsLaunchedUnknownNotAFailedRestart() {
    let s = Script()
    let dead = row(pid: 0, dead: true)
    s.reply = { argv in
      if argv.contains("respawn-pane") { return Script.timeout }
      if argv.contains("show-option") || argv.contains("show-options") { return Script.ok("%1") }
      return Script.ok(argv.contains("display-message") ? dead : "")
    }
    let (h, _) = host(s)
    #expect(throws: PtyHostError.paneUnreadable(launched: true)) { try h.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(s.count("respawn-pane") == 1 && s.count("new-window") == 0)
  }

  // MARK: R1-2 not launched is not launched

  @Test func anUnansweredSessionBeforeAnyLaunchIsNotLaunchedAndSendsNothing() {
    let s = Script()
    s.reply = { _ in Script.timeout }
    let (h, dir) = host(s)
    #expect(throws: PtyHostError.paneUnreadable(launched: false)) { try h.start(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(throws: PtyHostError.paneUnreadable(launched: false)) { try h.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(s.count("new-session") == 0 && s.count("respawn-pane") == 0 && s.count("new-window") == 0)
    #expect(launchFiles(dir) == 0)
    // the owner's Start anyway lets exactly one start through
    h.allowStartOverUnknown()
    _ = try? h.start(executable: "/bin/true", args: [], env: [:], cwd: "/")
    #expect(s.count("new-session") == 1, "Start anyway did not start")
    #expect(throws: PtyHostError.paneUnreadable(launched: false)) { try h.start(executable: "/bin/true", args: [], env: [:], cwd: "/") }
  }

  @Test func adoptPendingWithNoPaneIdFindsItBySessionAndNeverSaysGoneOnAnUnansweredLookup() {
    // the session cannot be asked about
    let a = Script()
    a.reply = { _ in Script.timeout }
    #expect(host(a).0.adoptPending() == .unknown)
    // the session is there but no pane can be told: unknown, never gone
    let b = Script()
    b.reply = { argv in argv.contains("has-session") ? Script.ok("") : Script.timeout }
    #expect(host(b).0.adoptPending() == .unknown)
    // tmux says there is no such session
    let c = Script()
    c.reply = { _ in Script.fail("can't find session: agent") }
    if case .gone = host(c).0.adoptPending() {} else { Issue.record("a session tmux says is not there is gone") }
    // one pane, found by session, alive
    let pid = getpid()
    let d = Script()
    d.reply = { argv in
      if argv.contains("show-option") || argv.contains("show-options") { return Script.fail("invalid option") }
      if argv.contains("list-panes") { return Script.ok("%1\n") }
      if argv.contains("display-message") { return Script.ok(self.row(pid: pid)) }
      return Script.ok("")
    }
    let (hd, _) = host(d)
    #expect(hd.adoptPending() == .adopted(pid: pid))
    // an agent that started before this launch is not this launch's
    let (he, _) = host(d)
    he.lastLaunchAt = Date().addingTimeInterval(3600)
    #expect(he.adoptPending() == .olderAgent(pid: pid))
  }

  // MARK: R1-3 the leader decides

  @Test func aDeadLeaderWithALiveGroupIsGone() throws {
    // a group leader that exits, leaving a member that ignores the hangup in its group
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    p.arguments = ["-e", "setpgrp(0,0); system('sleep 60 &'); exit 0;"]
    try p.run()
    p.waitUntilExit()
    let leader = p.processIdentifier
    defer { killpg(leader, SIGKILL) }
    #expect(ProcessInspect.groupAlive(leader), "control: the group still has a member")
    let (h, _) = host(Script())
    h.recordChild(leader, start: 1)
    #expect(h.recordedAgentAlive() == false, "a dead Main with a surviving child counted as alive")
    let refused = Script.fail("error connecting to /tmp/tmux-501/x (No such file or directory)")
    #expect(h.trustsGone(refused))
    // the worker side judges the leader too
    let probe = LiveSystem(loginEnv: { nil })
    let g = GroupSignaller(probe: probe)
    #expect(!g.leaderAlive(leader))
  }

  // MARK: R1-5 the server scan

  @Test func theServerScanOnlyCountsAServerOfOurSocket() {
    let socket = "talos"
    func has(_ lines: [String]) -> Bool { TmuxPtyHost.listsServer(lines.joined(separator: "\n"), socket: socket) }
    #expect(has(["/opt/homebrew/bin/tmux -L talos -f /x/tmux.conf new-session -d -s agent"]))
    #expect(!has(["/opt/homebrew/bin/tmux -L talos has-session -t =agent"]), "a client is not a server")
    #expect(!has(["/opt/homebrew/bin/tmux -L talos-2 -f /x/tmux.conf new-session -d"]), "another socket")
    #expect(!has(["/bin/zsh -c echo ' -L talos '"]), "a quoted command is not tmux")
    #expect(!has(["/usr/bin/vim notes -L talos"]), "argv[0] is not tmux")
    #expect(!has([]))
  }

  // MARK: R2-1 a new-window that did not answer

  /// The old pane is gone, the session lives on with another pane in it, and the new-window ran but did not answer: the look must not be made at
  /// the OLD pane id (that reads "gone" and opens a second window). The pane is found by what started after the launch; none or several is unknown.
  @Test func aTimedOutNewWindowIsNeverReadAsGoneFromTheOldPaneAndOpensNoSecondWindow() {
    let s = Script()
    s.reply = { argv in
      if argv.contains("new-window") { return Script.timeout }
      if argv.contains("show-option") || argv.contains("show-options") { return Script.ok("%1") }
      if argv.contains("list-panes") { return Script.ok("%2\n%9\n") }
      if argv.contains("display-message") { return Script.ok("||||||") }  // %1 is gone; the others cannot be told
      return Script.ok("")
    }
    let (h, _) = host(s)
    #expect(throws: PtyHostError.paneUnreadable(launched: true)) { try h.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(h.adoptPending() == .unknown, "the old pane's gone was taken for this launch's")
    #expect(throws: PtyHostError.paneUnreadable(launched: false)) { try h.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(s.count("new-window") == 1, "a second window was opened beside the agent")
  }
}

extension TmuxUnknownUnitTests {
  // MARK: R3-1 every live pane is refused

  /// An app attached to Main (nothing launched by this host), Main died, and somebody started another agent in the same pane before the
  /// restart: that live pane is refused, whoever's it is. Nothing proves it is not an agent in use.
  @Test func aRestartRefusesEveryLivePaneEvenOneItCannotIdentify() {
    let s = live()
    let (h, _) = host(s)
    h.recordChild(99_998, start: 1)  // the dead agent
    #expect(throws: PtyHostError.alreadyRunning) { try h.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(s.count("respawn-pane") == 0)
    // with a launch recorded, and a clock stepped back between the launch and the fork
    let s2 = live()
    let (h2, _) = host(s2)
    h2.lastLaunchAt = Date(timeIntervalSince1970: (ProcessInspect.basic(getpid())?.startTime ?? 0) + 10)
    #expect(throws: PtyHostError.alreadyRunning) { try h2.restart(executable: "/bin/true", args: [], env: [:], cwd: "/") }
    #expect(s2.count("respawn-pane") == 0)
  }
}
