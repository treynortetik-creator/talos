import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A thread session launches the claude Main launches: with an old claude earlier on the PATH and the new one in ~/.local/bin, the
/// thread runs the one in ~/.local/bin, through the launch source the app's tick builds.
@Suite("Thread sessions: the claude a thread launches", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerThreadClaudeTests {
  @Test func aThreadLaunchesTheClaudeInLocalBinNotAnOldOneEarlierOnThePath() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    let home = r.root + "/home"
    let oldDir = r.root + "/old-bin"
    let marker = r.root + "/launched"
    func script(_ path: String, _ body: String) throws {
      try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: path, contents: Data(("#!/bin/bash\n" + body + "\n").utf8), attributes: [.posixPermissions: 0o755])
    }
    try script(oldDir + "/claude", "echo old >> '\(marker)'\nexit 1")
    try script(home + "/.local/bin/claude", "echo new >> '\(marker)'\nexec '\(Rig.fixtures)/claude' \"$@\"")
    var env = r.env
    env["PATH"] = oldDir + ":/usr/bin:/bin:/usr/sbin:/sbin"
    let login = env
    var o = r.mgr.options
    o.claudePath = "claude"
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { login }), baseEnv: { login })
    var cfg = DesktopConfig.defaults
    cfg.claudePath = "auto"
    cfg.agentDir = r.agentDir
    let frozen = cfg
    // what the app's tick builds (`SupervisorController.launchSource` calls the same function)
    m.launchSource = {
      var src = WorkerManager.makeLaunchSource(frozen, loginEnv: login, home: home)
      src.permissionFlag = "--dangerously-skip-permissions"
      return src
    }
    r.record(m)
    r.mgr.detach()
    r.mgr = m
    m.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.state("trip") == "live" || r.state("trip") == "busy" }, "live: \(r.why("trip"))")
    let said = (try? String(contentsOfFile: marker, encoding: .utf8)) ?? ""
    #expect(said.split(separator: "\n").allSatisfy { $0 == "new" } && !said.isEmpty, "launched: \(said)")
  }

  /// R1-1: with "auto" and a login shell that could not be read, a standard ~/.local/bin install resolves, but the thread would start in
  /// the app's bare environment. The start is held, with its reason, until the login shell has answered.
  @Test func autoWithALoginShellThatCannotBeReadHoldsTheStartEvenWhenLocalBinHasClaude() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    let home = r.root + "/home"
    let marker = r.root + "/launched"
    let local = home + "/.local/bin/claude"
    try FileManager.default.createDirectory(atPath: (local as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    FileManager.default.createFile(
      atPath: local, contents: Data("#!/bin/bash\necho new >> '\(marker)'\nexec '\(Rig.fixtures)/claude' \"$@\"\n".utf8),
      attributes: [.posixPermissions: 0o755])
    let audit = r.root + "/supervisor.log"
    var app = r.env
    app["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    let launchEnv = WorkerLaunchEnv(probe: LiveSystem(loginEnv: { nil }), appEnv: app, overrides: { [:] }, auditLogPath: audit)
    var o = r.mgr.options
    o.auditLogPath = audit
    o.claudePath = "claude"
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { nil }), baseEnv: { launchEnv.env() })
    var cfg = DesktopConfig.defaults
    cfg.claudePath = "auto"
    cfg.agentDir = r.agentDir
    let frozen = cfg
    m.launchSource = { WorkerManager.makeLaunchSource(frozen, loginEnv: launchEnv.env(), home: home) }
    m.hasLoginEnv = { launchEnv.hasLoginEnv }
    r.record(m)
    r.mgr.detach()
    r.mgr = m
    m.startTicking()
    try r.wake("trip")
    usleep(1_500_000)  // several ticks
    let started: (WorkerManager.Event) -> Bool = { if case .started = $0 { return true } else { return false } }
    #expect(!r.allEvents.contains(where: started), "started in the bare environment: \(r.allEvents)")
    #expect(!FileManager.default.fileExists(atPath: marker), "claude was launched")
    #expect(r.state("trip") != "failed", "a held start is not a failure: \(r.why("trip"))")
    let log = (try? String(contentsOfFile: audit, encoding: .utf8)) ?? ""
    #expect(log.contains(" worker_start_held thread=trip reason=login_env_unreadable"), "the reason is in the log: \(log)")
  }

  /// R1-3: the phone sign-in's claude is the one threads start (`MainClaude`), not the first on a plain PATH.
  @Test func thePhoneSignInRunsTheClaudeInLocalBinNotAnOldOneOnThePath() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    let home = r.root + "/home"
    let oldDir = r.root + "/old-bin"
    let marker = r.root + "/signin"
    try FileManager.default.createDirectory(atPath: oldDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: home + "/.local/bin", withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: oldDir + "/claude", contents: Data("#!/bin/bash\necho old >> '\(marker)'\n".utf8), attributes: [.posixPermissions: 0o755])
    FileManager.default.createFile(atPath: home + "/.local/bin/claude", contents: Data("#!/bin/bash\necho new >> '\(marker)'\n".utf8), attributes: [.posixPermissions: 0o755])
    var env = r.env
    env["PATH"] = oldDir + ":/usr/bin:/bin:/usr/sbin:/sbin"
    var o = r.mgr.options
    o.claudePath = "claude"
    let login = env
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { login }), baseEnv: { login })
    r.mgr.detach()
    r.mgr = m
    _ = m.phoneSignInDeps().status()
    let said = (try? String(contentsOfFile: marker, encoding: .utf8)) ?? ""
    #expect(said.split(separator: "\n").allSatisfy { $0 == "new" } && !said.isEmpty, "ran: \(said)")
  }
}
