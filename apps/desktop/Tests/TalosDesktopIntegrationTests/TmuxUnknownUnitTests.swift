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

  private func launchFiles(_ dir: String) -> Int { ((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).count }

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
}

extension TmuxUnknownUnitTests {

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
