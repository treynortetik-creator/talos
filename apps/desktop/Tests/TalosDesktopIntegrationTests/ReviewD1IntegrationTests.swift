import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Regression tests for the dev-channel guard, through real tmux on the rig's private socket, real ptys and the
/// fake-claude fixtures. Every signal goes to a pid or group this test started. A failure is a finding.

/// LiveSystem with a few pids' snapshots replaced: stands in for pid reuse, which a test can't force.
final class RecyclingProbe: SystemProbe, @unchecked Sendable {
  let base: LiveSystem
  func send(_ request: URLRequest) -> PostOutcome { .failed }  // never the network
  private let lock = NSLock()
  private var fakes: [Int32: ProcessSnapshot] = [:]
  init(base: LiveSystem) { self.base = base }
  func fake(_ s: ProcessSnapshot) { lock.withLock { fakes[s.pid] = s } }
  func snapshot(_ pid: Int32) -> ProcessSnapshot? { lock.withLock { fakes[pid] } ?? base.snapshot(pid) }
  func psInfo(_ pid: Int32) -> PsInfo? { base.psInfo(pid) }
  func readFile(_ path: String) -> Data? { base.readFile(path) }
  func modifiedAt(_ path: String) -> Double? { base.modifiedAt(path) }
  func isExecutable(_ path: String) -> Bool { base.isExecutable(path) }
  func agents(claude: String, env: [String: String]) -> [AgentEntry]? { base.agents(claude: claude, env: env) }
  func cliVersion(claude: String, env: [String: String]) -> String? { base.cliVersion(claude: claude, env: env) }
  func loginShellEnv() -> [String: String]? { base.loginShellEnv() }
  func post(command: [String], thread: String, text: String, env: [String: String]) -> Bool {
    base.post(command: command, thread: thread, text: text, env: env)
  }
}

extension Rig {
  func tmuxRun(_ args: [String]) -> RunResult {
    ProcessRunner.run([Rig.tmuxPath!, "-L", socket, "-f", Rig.tmuxConf] + args, env: loginEnv)
  }
}

@Suite("Review D1: takeover whitelist", .serialized)
struct ReviewD1TakeoverTests {
  /// ourPgids = signaller groups ∪ previousChildPgid ∪ launch.childPid, by number only, and neither is cleared after
  /// Stop. Once that pid number is reused (macOS wraps pids about daily on a busy box), an owner's Terminal session
  /// that got it, and its Telegram poller in that group, are invisible to 4.2: Start launches a second poller that
  /// steals Telegram. The just-exited child must be matched by leader start time, not by number.
  @Test func aStoppedChildsRecycledPgidIsNotWhitelisted() throws {
    let kind: HostKind = Rig.hasTmux ? .tmux : .direct
    let r = try Rig(kind, scenario: "dev-dialog.sh", configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    let env = r.loginEnv
    let probe = RecyclingProbe(base: LiveSystem(loginEnv: { env }))
    let o = Supervisor.Options(
      name: "agent", configPath: r.configPath, home: r.home, talosAppHome: r.talosHome, auditLogPath: r.auditPath)
    let sup = Supervisor(options: o, host: r.host, probe: probe, timings: r.timings, random: { 0 })
    defer { sup.detach() }
    sup.startTicking()
    sup.start()
    #expect(r.wait(10) { r.screenContains(DialogMatcher.Strings.devTitle) })
    #expect(r.wait(5) { sup.status.needsYou == .confirmColdStart })
    r.humanEnter()
    #expect(r.wait(10) { sup.status.phase == .running }, "\(sup.status.phase)")
    let old = try #require(sup.status.childPid)
    sup.stop()
    #expect(r.wait(10) { stopReason(sup.status.phase) == .user && !ProcessInspect.alive(old) })

    // Later: the owner's own session got pid `old` (its group), and its poller wrote bot.pid.
    let poller = try r.spawn([Rig.fixtures + "/holder.sh"], commandLineHas: "server.ts")
    try "\(poller)".write(toFile: r.botPidPath, atomically: true, encoding: .utf8)
    let real = try #require(ProcessInspect.basic(poller))
    probe.fake(
      ProcessSnapshot(
        pid: poller, ppid: old, pgid: old, startTime: real.startTime, argv: ["bun", "run", "--cwd", "plugin", "server.ts"],
        cwd: "/elsewhere"))
    probe.fake(ProcessSnapshot(pid: old, ppid: 1, pgid: old, startTime: real.startTime, argv: ["claude", "--channels", "x"], cwd: "/elsewhere"))
    #expect(!sup.takeoverBlockers().isEmpty, "a live poller in a recycled group was whitelisted as ours")
    // Control: the same poller in any other group number blocks, so the whitelist is the only reason it didn't.
    probe.fake(
      ProcessSnapshot(
        pid: poller, ppid: 1, pgid: 99_998, startTime: real.startTime, argv: ["bun", "run", "--cwd", "plugin", "server.ts"],
        cwd: "/elsewhere"))
    #expect(sup.takeoverBlockers().map(\.resource) == [.telegram], "control")
  }
}

@Suite("Review D1: rollback command through a real shell")
struct ReviewD1RollbackTests {
  /// Copy Terminal command is pasted into a shell. Metacharacters in any field must reach claude verbatim, and run
  /// nothing.
  @Test func renderedCommandRunsExactlyTheFieldsInZsh() throws {
    let root = Rig.realPath(TestTemp.base) + "/talos-rv61-\(UUID().uuidString.prefix(8))"
    let dir = root + "/agent dir 'q' $(x)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: root) }
    let prog = root + "/bin/claude"
    try FileManager.default.createDirectory(atPath: root + "/bin", withIntermediateDirectories: true)
    try "#!/bin/bash\nprintf '%s\\0' \"$PWD\" \"$X\" \"$@\" > \"\(root)/out\"\n".write(
      toFile: prog, atomically: true, encoding: .utf8)
    chmod(prog, 0o755)
    let args = ["--a", "$(touch \(root)/pwn1)", "x;touch \(root)/pwn2", "it's", "`touch \(root)/pwn3`", "*", "l1\nl2"]
    let x = "v'$(touch \(root)/pwn4)\""
    let spec = LaunchSpec(agentDir: dir, env: ["X": x], program: prog, args: args, resumeId: Rig.sessionId)
    let r = ProcessRunner.run(["/bin/zsh", "-f", "-c", spec.render()], env: ["PATH": "/usr/bin:/bin"], cwd: root)
    #expect(r.ok, "\(r.err)")
    let out = (try? Data(contentsOf: URL(fileURLWithPath: root + "/out"))) ?? Data()
    let fields = out.split(separator: 0, omittingEmptySubsequences: false).map { String(decoding: $0, as: UTF8.self) }
    #expect(Array(fields.prefix(fields.count - 1)) == [dir, x] + args + ["--resume", Rig.sessionId])
    for n in 1...4 { #expect(!FileManager.default.fileExists(atPath: "\(root)/pwn\(n)"), "pwn\(n) ran") }
  }
}
