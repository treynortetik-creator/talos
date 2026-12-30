import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

@Suite("tmux that does not answer is not an agent that is gone", .enabled(if: Rig.hasTmux))
struct TmuxUnknownTests {
  /// What the shim prints when it refuses a read: the wording a busy, live server also prints.
  static let noServer = "no server running on /private/tmp/tmux-501/talos-test"
  /// Never read as gone, even once the agent has died.
  static let refused = "error connecting to /private/tmp/tmux-501/talos-test (Connection refused)"

  final class Shim {
    let path: String
    let armed: String
    let healed: String
    init(_ r: Rig, armOn: String, refusal: String = TmuxUnknownTests.noServer) throws {
      path = r.root + "/tmux-unknown-shim"
      armed = r.root + "/shim-armed"
      healed = r.root + "/shim-healed"
      try """
      #!/bin/bash
      sub=""
      for a in "$@"; do
        case "$a" in new-session|respawn-pane|new-window|display-message|has-session|list-panes|capture-pane|kill-session|show-option|show-options|set-option) sub="$a"; break ;; esac
      done
      if [ -f '\(armed)' ] && [ ! -f '\(healed)' ]; then
        case "$sub" in
          display-message|has-session|list-panes|capture-pane|show-option|show-options|set-option) echo '\(refusal)' >&2; exit 1 ;;
        esac
      fi
      '\(Rig.tmuxPath!)' "$@"
      rc=$?
      if [ "$sub" = '\(armOn)' ] && [ ! -f '\(healed)' ]; then : > '\(armed)'; fi
      exit $rc
      """.write(toFile: path, atomically: true, encoding: .utf8)
      chmod(path, 0o755)
    }
    func heal() { FileManager.default.createFile(atPath: healed, contents: Data()) }
  }

  private func make(_ scenario: String = "main-usage-limit.sh", env: [String: String] = [:], timings: Supervisor.Timings? = nil, after: Double = 0) throws -> Rig {
    var t = timings ?? Rig.defaultTimings()
    t.promptSettle = 0.6
    t.unreachableAfter = after  // the owner's notice after this many seconds of unanswered looks: shortened for the tests (never the 60 of the app)
    let r = try Rig(.tmux, scenario: scenario, env: env, timings: t)
    r.boundedReadDeadline = 0.4  // a bounded read gives up sooner: the tests wait on ticks
    return r
  }

  /// A /tmp cleanup (or another TMUX_TMPDIR) removes the socket file while the server and its agent live on: every read then says "error
  /// connecting to <path> (No such file or directory)". One agent, the same pid, nothing started beside it, nothing killed; the owner is
  /// told after the limit; the server recreates its socket on SIGUSR1 and the agent is looked after again.
  @Test func deletingTheTmuxSocketUnderALiveSessionNeverStartsASecondOne() throws {
    let r = try make()
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase()) audit: \(r.audit)")
    let live = try #require(r.sup.status.childPid)
    let serverPid = Int32(ProcessRunner.run([Rig.tmuxPath!, "-L", r.socket, "display-message", "-p", "#{pid}"], env: ["PATH": "/usr/bin:/bin"]).out
      .trimmingCharacters(in: .whitespacesAndNewlines))
    let socketPath = "/tmp/tmux-\(getuid())/\(r.socket)"
    #expect(FileManager.default.fileExists(atPath: socketPath), "control: the socket file is there")
    #expect(serverPid != nil)
    unlink(socketPath)
    defer { if let p = serverPid { kill(p, SIGUSR1) } }  // (Rig.teardown ends any server kill-server cannot reach)
    // the running supervisor: its polls and ticks read "gone" and must not act on it
    // timing-ok: a negative window: several polls of 0.2 s must pass without a false exit
    #expect(!r.wait(2.5) { r.sup.tickNow(); return r.audit.contains(" exit ") || !isRunning(r.phase()) }, "reported lost: \(r.phase()) \(r.audit)")
    // a second copy of the app launching now: it attaches to nothing it can see, and starts nothing
    r.sup.detach()
    let s2 = r.makeSupervisor()
    s2.startTicking()
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(10) { r.audit.contains("attach_unanswered") }, Comment(rawValue: r.audit))
    for _ in 0..<(Supervisor.unreachableReads + 1) { s2.tickNow() }
    #expect(r.starts.count == 1, "a second agent was started: \(r.starts)")
    #expect(kill(live, 0) == 0, "control: the agent is alive")
    #expect(s2.status.agentUnreachable, "told after the limit")
    if let p = serverPid { kill(p, SIGUSR1) }  // the server makes its socket again
    #expect(r.wait(20) { s2.tickNow(); return s2.status.startKind == .attached }, "\(s2.status.phase) audit: \(r.audit)")
    #expect(s2.status.childPid == live && r.starts.count == 1, "the same agent, adopted")
    #expect(!s2.status.agentUnreachable)
  }
}

/// The host's own judgments, with a scripted tmux.
@Suite("tmux host: what counts as gone", .serialized)
struct TmuxHostGoneTests {
  private func host(_ script: @escaping @Sendable ([String]) -> RunResult) -> TmuxPtyHost {
    let dir = NSTemporaryDirectory() + "talos-hostgone-\(UUID().uuidString.prefix(6))"
    return TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: "talos-test-\(getpid())-gone\(UInt32.random(in: 0..<UInt32.max))", configPath: "/dev/null"), launchDir: dir,
      baseEnv: [:], pollInterval: 1,
      runner: { argv, _, _ in argv.first == "/bin/ps" ? ProcessRunner.run(argv, env: ["PATH": "/usr/bin:/bin"]) : script(argv) },
      sendSignal: { _, _ in })
  }

  private func err(_ text: String) -> RunResult { RunResult(status: 1, stdout: Data(), stderr: Data(text.utf8), timedOut: false) }
  private static let noFile = "error connecting to /tmp/tmux-501/x (No such file or directory)"

  @Test(.enabled(if: Rig.hasTmux)) func aThreadsRefusedSocketWithItsAgentAliveIsNotGone() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    for text in [TmuxUnknownTests.noServer, Self.noFile] {
      #expect(!r.mgr.goneForSure(err(text), group: getpgrp()), "\(text): the thread's agent group is alive")
    }
    #expect(r.mgr.goneForSure(err("can't find session: t-trip"), group: getpgrp()), "tmux answered")
  }

  @Test func aReusedPidIsNotTheSameAgent() {
    let h = host { _ in RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false) }
    h.recordChild(getpid(), start: 1)  // the pid is alive, but it started at another time than the agent did
    #expect(h.trustsGone(err(Self.noFile)), "a reused pid kept us on unknown")
    h.recordChild(getpid())  // its own start time: the same process
    #expect(!h.trustsGone(err(Self.noFile)))
  }
}
