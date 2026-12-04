import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// "Reset and start" ends THIS user's own server for the host's socket and nothing else. Every socket here is a private `talos-test-rst-*` one:
/// never `-L talos`, which on a real Mac is the owner's live agent.
@Suite("Reset signals only this user's own talos server", .serialized, .enabled(if: Rig.hasTmux))
struct TmuxResetTests {
  static let tmuxDir = "/tmp/tmux-\(getuid())"

  private func tempRoot() throws -> String {
    let p = (TestTemp.base as NSString).appendingPathComponent("talos-d1-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
    return p
  }

  private func tmux(_ socket: String, _ args: String...) -> RunResult {
    ProcessRunner.run([Rig.tmuxPath!, "-L", socket] + args, env: ["PATH": "/usr/bin:/bin"], timeout: 10)
  }

  private func serverPid(_ socket: String) -> Int32? {
    let l = ProcessRunner.run(["/usr/sbin/lsof", "-nP", "-a", "-U", "-F", "p", "--", (try? TestTemp.real(Self.tmuxDir + "/" + socket)) ?? ""], env: ["PATH": "/usr/bin:/bin:/usr/sbin"], timeout: 5)
    return OwnTmuxServer.parseLsof(l.out + "u\(getuid())\n").first?.pid
  }

  private func hangingKillServerShim(_ dir: String) throws -> String {
    let p = dir + "/tmux-hang-shim"
    try """
    #!/bin/bash
    for a in "$@"; do
      if [ "$a" = kill-server ]; then exec sleep 30; fi
    done
    echo 'no server running on /private/tmp/tmux-501/x' >&2
    exit 1
    """.write(toFile: p, atomically: true, encoding: .utf8)
    chmod(p, 0o755)
    return p
  }

  @Test func aServerThatIgnoresKillServerIsSignalledAndAnotherSocketsServerIsNotTouched() throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let target = "talos-test-rst-a-\(getpid())", other = "talos-test-rst-b-\(getpid())"
    defer { _ = tmux(target, "kill-server"); _ = tmux(other, "kill-server") }
    #expect(tmux(target, "new-session", "-d", "-s", "agent", "sleep 300").ok)
    #expect(tmux(other, "new-session", "-d", "-s", "agent", "sleep 300").ok)
    let targetPid = try #require(serverPid(target)), otherPid = try #require(serverPid(other))
    #expect(targetPid != otherPid)
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: try hangingKillServerShim(root), socket: target, configPath: Rig.tmuxConf), launchDir: root + "/launch",
      baseEnv: ProcessInfo.processInfo.environment, pollInterval: 1)
    let outcome = host.resetServer()
    #expect(outcome == .reset, "\(outcome)")
    #expect(kill(targetPid, 0) != 0, "the target server is gone")
    #expect(kill(otherPid, 0) == 0, "a server on another socket was never touched")
    #expect(tmux(other, "has-session", "-t", "=agent").ok)
  }

  @Test func nothingIsSignalledForAServerOfAnotherUserAnotherSocketOrAnotherProgram() throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let socket = "talos-test-rst-fake-\(getpid())"
    try FileManager.default.createDirectory(atPath: Self.tmuxDir, withIntermediateDirectories: true)
    let file = Self.tmuxDir + "/" + socket
    FileManager.default.createFile(atPath: file, contents: Data())  // the path lsof is asked about
    defer { try? FileManager.default.removeItem(atPath: file) }
    let me = getuid()
    let signals = LockedList()
    let runner: TmuxPtyHost.Runner = { argv, _, _ in
      let ok = { (s: String) in RunResult(status: 0, stdout: Data(s.utf8), stderr: Data(), timedOut: false) }
      if argv.first == "/usr/sbin/lsof" { return ok("p4242\nctmux\nu0\np4243\nctmux\nu\(me)\np4244\ncpython\nu\(me)\n") }
      if argv.first == "/bin/ps" {
        return ok("4242 0 tmux -L \(socket) new-session -d\n4243 \(me) tmux -L talos-test-other new-session -d\n4244 \(me) python -L \(socket)\n")
      }
      return RunResult(status: 1, stdout: Data(), stderr: Data("no server running".utf8), timedOut: false)
    }
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: socket, configPath: Rig.tmuxConf), launchDir: root, baseEnv: [:], pollInterval: 1,
      runner: runner, sendSignal: { pid, sig in signals.add("\(pid):\(sig)") })
    _ = host.resetServer()
    #expect(signals.all.isEmpty, "signalled \(signals.all)")
  }

  /// A look that fails is "I could not look", never "nothing there": nothing is signalled and the reset says it failed.
  @Test(arguments: ["/usr/sbin/lsof", "/bin/ps"]) func aFailedLookIsAFailedResetAndNothingIsSignalled(failing: String) throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let socket = "talos-test-rst-look-\(getpid())-\(failing.count)"
    try FileManager.default.createDirectory(atPath: Self.tmuxDir, withIntermediateDirectories: true)
    let file = Self.tmuxDir + "/" + socket
    FileManager.default.createFile(atPath: file, contents: Data())
    defer { try? FileManager.default.removeItem(atPath: file) }
    let me = getuid()
    let signals = LockedList()
    let runner: TmuxPtyHost.Runner = { argv, _, _ in
      let ok = { (s: String) in RunResult(status: 0, stdout: Data(s.utf8), stderr: Data(), timedOut: false) }
      if argv.first == failing { return RunResult(status: 2, stdout: Data(), stderr: Data("can't look".utf8), timedOut: false) }
      if argv.first == "/usr/sbin/lsof" { return ok("p4242\nctmux\nu\(me)\n") }
      if argv.first == "/bin/ps" { return ok("4242 \(me) tmux -L \(socket) new-session -d\n") }
      return RunResult(status: 1, stdout: Data(), stderr: Data("no server running".utf8), timedOut: false)
    }
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: socket, configPath: Rig.tmuxConf), launchDir: root, baseEnv: [:], pollInterval: 1,
      runner: runner, sendSignal: { pid, sig in signals.add("\(pid):\(sig)") })
    let outcome = host.resetServer()
    if case .failed = outcome {} else { Issue.record("a look that failed was read as \(outcome)") }
    #expect(signals.all.isEmpty, "signalled \(signals.all)")
  }

  /// The socket file was removed under a live server (a temp-folder cleaner): nothing holds the path any more, but the server is still there. It is
  /// found by its own argv (this user's `tmux -L <socket>`), ended, and only then is the reset a reset.
  @Test func aServerWhoseSocketFileWasRemovedIsStillEnded() throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let target = "talos-test-rst-gone-\(getpid())"
    #expect(tmux(target, "new-session", "-d", "-s", "agent", "sleep 300").ok)
    let pid = try #require(serverPid(target))
    defer {
      if kill(pid, 0) == 0 { kill(pid, SIGKILL) }  // the server this test started
    }
    try FileManager.default.removeItem(atPath: Self.tmuxDir + "/" + target)
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: Rig.tmuxPath!, socket: target, configPath: Rig.tmuxConf), launchDir: root + "/launch",
      baseEnv: ProcessInfo.processInfo.environment, pollInterval: 1)
    let outcome = host.resetServer()
    #expect(kill(pid, 0) != 0, "the server is still running after the reset said \(outcome)")
    #expect(outcome == .reset, "\(outcome)")
  }

  /// A path that does not resolve and a ps that cannot be read: never "nothing there".
  @Test func aMissingSocketFileAndAFailedPsIsAFailedReset() throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let socket = "talos-test-rst-noplace-\(getpid())"
    let signals = LockedList()
    let runner: TmuxPtyHost.Runner = { argv, _, _ in
      if argv.first == "/bin/ps" { return RunResult(status: 2, stdout: Data(), stderr: Data("can't look".utf8), timedOut: false) }
      return RunResult(status: 1, stdout: Data(), stderr: Data("no server running".utf8), timedOut: false)
    }
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: socket, configPath: Rig.tmuxConf), launchDir: root, baseEnv: [:], pollInterval: 1,
      runner: runner, sendSignal: { pid, sig in signals.add("\(pid):\(sig)") })
    let outcome = host.resetServer()
    if case .failed = outcome {} else { Issue.record("a look that failed was read as \(outcome)") }
    #expect(signals.all.isEmpty, "signalled \(signals.all)")
  }

  /// SIGKILL goes only to a process that was already sent SIGTERM: a server another start made in between passes the same rule at the second look,
  /// but it is not the one the owner's reset set out to end.
  @Test func sigkillGoesOnlyToWhatWasSentSigterm() throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let socket = "talos-test-rst-fresh-\(getpid())"
    try FileManager.default.createDirectory(atPath: Self.tmuxDir, withIntermediateDirectories: true)
    let file = Self.tmuxDir + "/" + socket
    FileManager.default.createFile(atPath: file, contents: Data())
    defer { try? FileManager.default.removeItem(atPath: file) }
    let me = getuid()
    let signals = LockedList(), lsofCalls = LockedList()
    let (old, fresh) = (99_001, 99_002)
    let runner: TmuxPtyHost.Runner = { argv, _, _ in
      let ok = { (s: String) in RunResult(status: 0, stdout: Data(s.utf8), stderr: Data(), timedOut: false) }
      let row = { (pid: Int) in "\(pid) \(me) tmux -L \(socket) new-session -d\n" }
      if argv.first == "/usr/sbin/lsof" {
        lsofCalls.add("x")
        let n = lsofCalls.all.count
        // looks 1 and 2: the old server; look 3 (after SIGTERM): the old one and a fresh one; after that: nothing
        if n <= 2 { return ok("p\(old)\nctmux\nu\(me)\n") }
        if n == 3 { return ok("p\(old)\nctmux\nu\(me)\np\(fresh)\nctmux\nu\(me)\n") }
        return RunResult(status: 1, stdout: Data(), stderr: Data(), timedOut: false)
      }
      if argv.first == "/bin/ps" { return ok(row(old) + row(fresh)) }
      return RunResult(status: 1, stdout: Data(), stderr: Data("no server running".utf8), timedOut: false)
    }
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: socket, configPath: Rig.tmuxConf), launchDir: root, baseEnv: [:], pollInterval: 1,
      runner: runner, sendSignal: { pid, sig in signals.add("\(pid):\(sig)") })
    _ = host.resetServer()
    #expect(signals.all.contains("\(old):\(SIGTERM)"), "the old server was sent SIGTERM: \(signals.all)")
    #expect(!signals.all.contains("\(fresh):\(SIGKILL)") && !signals.all.contains("\(fresh):\(SIGTERM)"), "a fresh server was signalled: \(signals.all)")
  }

  /// Every look names the host's own socket's path, and never another: the `talos` path is only ever named by a host whose socket is `talos`.
  @Test func aResetNamesOnlyItsOwnSocketsPath() throws {
    let root = try tempRoot()
    defer { try? FileManager.default.removeItem(atPath: root) }
    let socket = "talos-test-rst-own-\(getpid())"
    try FileManager.default.createDirectory(atPath: Self.tmuxDir, withIntermediateDirectories: true)
    let file = Self.tmuxDir + "/" + socket
    FileManager.default.createFile(atPath: file, contents: Data())
    defer { try? FileManager.default.removeItem(atPath: file) }
    let seen = LockedList()
    let runner: TmuxPtyHost.Runner = { argv, _, _ in
      seen.add(argv.joined(separator: " "))
      return RunResult(status: 1, stdout: Data(), stderr: Data(), timedOut: false)
    }
    let host = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: socket, configPath: Rig.tmuxConf), launchDir: root, baseEnv: [:], pollInterval: 1,
      runner: runner, sendSignal: { _, _ in })
    _ = host.resetServer()
    #expect(seen.all.contains { $0.contains("lsof") && $0.hasSuffix("/" + socket) }, "no look at the socket's path: \(seen.all)")
    for line in seen.all {
      #expect(!line.hasSuffix("/talos") && !line.contains("-L talos ") && !line.hasSuffix("-L talos"), "named the owner's socket: \(line)")
    }
  }

  /// A private shim in front of a real server, a supervisor that gave up on it, and a host whose own lookups can be made to fail.
  private func gaveUp(_ r: Rig, runner custom: ((@Sendable ([String], [String: String]?, Double) -> RunResult))? = nil) throws -> (s2: Supervisor, shim: TmuxUnknownTests.Shim, old: Int32) {
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase())")
    let old = try #require(r.sup.status.childPid)
    r.sup.detach()
    let shim = try TmuxUnknownTests.Shim(r, armOn: "never", refusal: .refused)
    FileManager.default.createFile(atPath: shim.armed, contents: Data())
    r.tmuxBin = shim.path
    if let custom {
      let env = r.loginEnv
      let socket = r.socket, dir = r.launchDir, poll = r.hostPollInterval
      r.wrapHost = { _ in
        TmuxPtyHost(
          commands: TmuxCommands(tmux: shim.path, socket: socket, configPath: Rig.tmuxConf), launchDir: dir, baseEnv: env, pollInterval: poll,
          runner: custom, sendSignal: { _, _ in })
      }
    }
    let s2 = r.makeSupervisor()
    s2.startTicking()
    s2.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.audit.contains("attach_unanswered") }, Comment(rawValue: r.audit))
    s2.start()
    #expect(r.wait(10) { s2.status.agentUnreachable })
    r.clock.advance(35)
    #expect(r.wait(10) { "\(s2.status.phase)".contains("tmuxUnanswered") }, "\(s2.status.phase) audit: \(r.audit)")
    return (s2, shim, old)
  }

  private func rig() throws -> Rig {
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    let r = try Rig(.tmux, scenario: "main-usage-limit.sh", env: [:], timings: t)
    r.boundedReadDeadline = 0.4
    return r
  }

  /// lsof that cannot look: the reset fails, nothing is signalled, and no agent is started against a server that may still hang. It is the plain
  /// "can't reach it" card (not the restart-your-Mac one), and the slow look goes on: the agent that kept running comes back once tmux answers.
  @Test func aResetThatCouldNotLookFailsAndNeverStartsAnAgent() throws {
    let r = try rig()
    defer { r.teardown() }
    let env = r.loginEnv
    let (s2, shim, old) = try gaveUp(r) { argv, e, t in
      if argv.first == "/usr/sbin/lsof" { return RunResult(status: 2, stdout: Data(), stderr: Data("lsof: cannot look".utf8), timedOut: false) }
      return ProcessRunner.run(argv, env: e ?? env, timeout: t)
    }
    shim.heal()
    s2.resetAndStart()
    #expect(r.wait(30) { r.audit.contains("tmux_reset_failed") }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(s2.status.phase == .stopped(.tmuxUnanswered), "\(s2.status.phase)")
    #expect(r.starts.count == 1, "an agent was started: \(r.starts)")
    #expect(kill(old, 0) == 0, "the old agent was not touched")
    r.clock.advance(15)
    #expect(r.wait(20) { s2.tickNow(); return s2.status.phase == .running && s2.status.childPid == old }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(r.starts.count == 1)
  }

  /// A server still listed after SIGKILL is the one case that says to restart the Mac; the slow look goes on there too.
  @Test func aServerThatSurvivesSigkillSaysRestartTheMacAndKeepsLooking() throws {
    let r = try rig()
    defer { r.teardown() }
    let env = r.loginEnv, socket = r.socket, me = getuid()
    let (s2, shim, old) = try gaveUp(r) { argv, e, t in
      let ok = { (s: String) in RunResult(status: 0, stdout: Data(s.utf8), stderr: Data(), timedOut: false) }
      if argv.first == "/usr/sbin/lsof" { return ok("p99001\nctmux\nu\(me)\n") }
      if argv.first == "/bin/ps" { return ok("99001 \(me) tmux -L \(socket) new-session -d\n") }
      return ProcessRunner.run(argv, env: e ?? env, timeout: t)
    }
    shim.heal()
    s2.resetAndStart()
    #expect(r.wait(40) { r.audit.contains("tmux_reset_failed") }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(s2.status.phase == .stopped(.tmuxResetFailed), "\(s2.status.phase)")
    // the fake list is what keeps it "running": the real server went with kill-server, so the next look finds nothing and the card ends
    #expect(kill(old, 0) != 0)
    r.clock.advance(15)
    #expect(r.wait(20) { s2.tickNow(); return s2.status.phase == .idle }, "the look stopped after the failed reset: \(s2.status.phase) audit: \(r.audit)")
  }

  /// The tick does nothing while a reset runs. The state that matters is the one the owner presses the button in: Talos gave up, and the old agent
  /// is still alive. Once tmux answers again, the slow look at a silent window would attach that agent under the reset, which then ends it.
  @Test func aTickDuringAResetStartsNothing() throws {
    let r = try rig()
    defer { r.teardown() }
    let env = r.loginEnv
    let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0)
    let once = LockedList(), holds = LockedList()
    r.tuneOptions = { o in o.resetHold = { holds.add($0 ? "on" : "off") } }
    let (s2, shim, old) = try gaveUp(r) { argv, e, t in
      if argv.first == "/usr/sbin/lsof", once.all.isEmpty {
        once.add("x")
        entered.signal()
        release.wait()
      }
      return ProcessRunner.run(argv, env: e ?? env, timeout: t)
    }
    s2.resetAndStart()
    #expect(entered.wait(timeout: .now() + 20) == .success, "the reset never looked")
    #expect(holds.all == ["on"], "the thread sessions' manager is held from the moment the reset begins: \(holds.all)")
    shim.heal()  // tmux answers again; the old agent is still running
    r.clock.advance(15)
    for _ in 0..<8 {
      s2.tickNow()
      usleep(150_000)
    }
    #expect(!r.audit.contains("tmux_answered_agent_found"), "a tick attached to the agent under the reset: \(r.audit)")
    #expect(s2.status.phase != .running && r.starts.count == 1, "a tick acted during the reset: \(s2.status.phase) \(r.starts)")
    release.signal()
    #expect(r.wait(40) { s2.tickNow(); return r.starts.count == 2 && s2.status.phase == .running }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(kill(old, 0) != 0, "the old agent went with the old server")
    #expect(holds.all == ["on", "off"], "and let go when it ends: \(holds.all)")
  }

  /// Talos opens on a tmux that does not answer: the menu does not say "not started" while an agent may be running.
  @Test func anUnansweredTmuxAtLaunchIsSaidAtOnce() throws {
    let r = try rig()
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase())")
    r.sup.detach()
    let shim = try TmuxUnknownTests.Shim(r, armOn: "never", refusal: .refused)
    FileManager.default.createFile(atPath: shim.armed, contents: Data())
    r.tmuxBin = shim.path
    let s2 = r.makeSupervisor()
    s2.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.audit.contains("attach_unanswered") }, Comment(rawValue: r.audit))
    #expect(s2.status.tmuxWait != .none, "no word that tmux does not answer: \(s2.status.tmuxWait)")
    #expect(FirstStartCheck.state(s2.status) == .waitingForWindow)
  }

  /// After Talos gave up, a tmux that answers again brings the agent that kept running back, without a button.
  @Test func aTmuxThatAnswersAgainBringsARunningAgentBack() throws {
    let r = try rig()
    defer { r.teardown() }
    let (s2, shim, old) = try gaveUp(r)
    shim.heal()
    r.clock.advance(15)
    #expect(r.wait(20) { s2.tickNow(); return s2.status.phase == .running && s2.status.childPid == old }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(r.starts.count == 1)
  }

  /// The whole flow: the supervisor gives up on a silent tmux, and "Reset and start" ends the old server and starts again.
  @Test func resetAndStartEndsTheOldServerAndStartsAgain() throws {
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    let r = try Rig(.tmux, scenario: "main-usage-limit.sh", env: [:], timings: t)
    r.boundedReadDeadline = 0.4
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase())")
    let old = try #require(r.sup.status.childPid)
    r.sup.detach()
    let shim = try TmuxUnknownTests.Shim(r, armOn: "never", refusal: .refused)
    FileManager.default.createFile(atPath: shim.armed, contents: Data())
    r.tmuxBin = shim.path
    let s2 = r.makeSupervisor()
    s2.startTicking()
    s2.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.audit.contains("attach_unanswered") }, Comment(rawValue: r.audit))
    s2.start()
    #expect(r.wait(10) { s2.status.agentUnreachable })
    // the Mac says so at once: the menu line and the setup screen, with Start anyway as the one button
    #expect(s2.status.tmuxWait == .starting(canStartAnyway: true), "\(s2.status.tmuxWait)")
    #expect(FirstStartCheck.state(s2.status) == .waitingForWindow)
    r.clock.advance(35)
    #expect(r.wait(10) { "\(s2.status.phase)".contains("tmuxUnanswered") }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(s2.status.tmuxWait == .none && FirstStartCheck.state(s2.status) == .windowUnanswered)
    #expect(FirstStartCheck.State.windowUnanswered.message.contains("Reset and start") && !FirstStartCheck.State.windowUnanswered.message.contains("Terminal"))
    shim.heal()
    s2.resetAndStart()
    #expect(r.wait(40) { s2.tickNow(); return r.starts.count == 2 && s2.status.phase == .running }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(kill(old, 0) != 0, "the old agent went with the old server")
    #expect(r.audit.contains("tmux_reset_done"), Comment(rawValue: r.audit))
  }
}

final class LockedList: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  func add(_ s: String) { lock.withLock { items.append(s) } }
  var all: [String] { lock.withLock { items } }
}
