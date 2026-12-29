import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

private final class FakeLogin: @unchecked Sendable {
  private let lock = NSLock()
  private var answer: [String: String]?
  init(answer: [String: String]?) { self.answer = answer }
  func set(answer: [String: String]?) { lock.withLock { self.answer = answer } }
  var probe: LiveSystem {
    LiveSystem(loginEnv: { [self] in lock.withLock { answer } })
  }
}

private final class FakeClock: @unchecked Sendable {
  private let lock = NSLock()
  private var t: Double = 1000
  var now: Double { lock.withLock { t } }
  func advance(_ s: Double) { lock.withLock { t += s } }
}

private let loginPath = "/home/alex/login/bin:/usr/bin:/bin"

@Suite("Thread sessions: the environment of each start (review R1-7)")
struct WorkerLoginEnvTests {
  @Test func aSessionMarkerOrWorkerSwitchInTheLoginEnvNeverReachesAStartAndDesktopJsonCannotSetAMarker() async {
    let login = FakeLogin(answer: [
      "PATH": loginPath, "CLAUDECODE": "1", "TMUX": "/tmp/x,1,0", "ENABLE_CLAUDEAI_MCP_SERVERS": "false", "SHLVL": "3",
    ])
    let e = WorkerLaunchEnv(probe: login.probe, appEnv: [:], overrides: { ["CLAUDECODE": "1", "OK": "1"] }, auditLogPath: nil)
    let env = await Task.detached { e.env() }.value
    for k in ["CLAUDECODE", "TMUX", "ENABLE_CLAUDEAI_MCP_SERVERS", "SHLVL"] { #expect(env[k] == nil, "\(k) reached a start") }
    #expect(env["OK"] == "1" && env["PATH"] == loginPath)
  }
}

/// The real worker manager, real tmux and the fake claude, wired the way the Mac app wires them (`baseEnv: { launchEnv.env() }`).
@Suite("Thread sessions: a start with an unreadable login shell (review R1-7)", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerLoginEnvStartTests {

  /// Review R1-6: `desktop.json` `env` is Main's too. What marks a process as Main's bridge must not ride it into a worker.
  @Test func mainOnlyVariablesInDesktopJsonEnvNeverReachAWorker() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    // only desktop.json carries them here
    let app = r.env.filter { !["TALOS_APP_BRIDGE", "MCP_PROTOCOL_NEGOTIATION", "TELEGRAM_BOT_TOKEN"].contains($0.key) }
    let launchEnv = WorkerLaunchEnv(
      probe: LiveSystem(loginEnv: { app }), appEnv: app,
      overrides: {
        ["TALOS_APP_BRIDGE": "1", "MCP_PROTOCOL_NEGOTIATION": "legacy", "TELEGRAM_BOT_TOKEN": "123:not-a-real-token", "TALOS_TEST_PINNED": "yes"]
      }, auditLogPath: nil)
    let m = WorkerManager(options: r.mgr.options, probe: LiveSystem(loginEnv: { app }), baseEnv: { launchEnv.env() })
    r.record(m)
    r.mgr.detach()
    r.mgr = m
    m.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.state("trip") == "live" || r.state("trip") == "busy" }, "live: \(r.why("trip"))")
    let env = r.lines(r.envLog + ".trip")
    #expect(env.contains("TALOS_TEST_PINNED=yes"), "precondition: desktop.json env reached the worker: \(env)")
    for k in ["TALOS_APP_BRIDGE", "MCP_PROTOCOL_NEGOTIATION", "TELEGRAM_BOT_TOKEN"] {
      #expect(!env.contains { $0.hasPrefix(k + "=") }, "\(k) from desktop.json env is in the worker's environment")
    }
  }

  /// Review R1-2: the first login-shell read failed and `desktop.json` pins no PATH, so the only PATH is the app's bare one and
  /// claude is not on it. The start is held, not launched into a crash loop, and goes ahead once the login shell answers.
  @Test func withNoLoginEnvAndNoClaudeOnThePathAStartIsHeldUntilTheLoginShellAnswers() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    let audit = r.root + "/supervisor.log"
    var app = r.env
    app["PATH"] = "/nonexistent-launchd-path"
    var good = r.env
    good["PATH"] = Rig.fixtures + ":/usr/bin:/bin:/usr/sbin:/sbin"
    let login = FakeLogin(answer: nil)
    let clock = FakeClock()
    let launchEnv = WorkerLaunchEnv(probe: login.probe, appEnv: app, overrides: { [:] }, auditLogPath: audit, clock: { clock.now })
    var o = r.mgr.options
    o.auditLogPath = audit
    o.claudePath = "claude"  // "auto" before the login shell has said where claude is
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { nil }), baseEnv: { launchEnv.env() })
    m.hasLoginEnv = { launchEnv.hasLoginEnv }
    r.record(m)
    r.mgr.detach()
    r.mgr = m
    m.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { m.queue.sync { m.rt["trip"]?.heldSince != nil } })
    r.ticksPass()
    let started: (WorkerManager.Event) -> Bool = { if case .started = $0 { return true } else { return false } }
    #expect(!r.allEvents.contains(where: started), "launched on the bare PATH: \(r.allEvents)")
    #expect(r.state("trip") != "failed", "a held start is not a failure: \(r.why("trip"))")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/launch.sh"), "nothing is written for a held start")
    let log = { (try? String(contentsOfFile: audit, encoding: .utf8)) ?? "" }
    // the login shell comes back: the held start goes ahead by itself, with the login PATH
    login.set(answer: good)
    clock.advance(31)
    #expect(r.wait(15) { r.state("trip") == "live" || r.state("trip") == "busy" }, "live: \(r.why("trip")), log: \(log())")
    #expect(r.lines(r.envLog + ".trip").contains("PATH=" + good["PATH"]!))
  }
}
