import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// TALOS_PYTHON and the app's python folder first on PATH reach what the supervisor launches: Main (a real pty and tmux, the fake claude
/// dumps the environment it got) and a thread session (its permission hook runs on that python). This deliberately changes what
/// `python3` resolves to for those sessions.
@Suite("App python reaches Main and the workers", .serialized)
struct AppPythonLaunchTests {
  /// What goes first on PATH: the wrapper's folder, then the interpreter's.
  private func front(_ bin: String) -> String { (bin as NSString).deletingLastPathComponent + "/agent-bin:" + bin }

  private func fakeApp(in root: String) throws -> (bin: String, real: String) {
    let bin = root + "/python/bin"
    try FileManager.default.createDirectory(atPath: bin, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try FileManager.default.copyItem(atPath: "/bin/echo", toPath: bin + "/python3.12")
    chmod(bin + "/python3.12", 0o700)
    chmod(root + "/python", 0o700)
    try FileManager.default.createSymbolicLink(atPath: bin + "/python3", withDestinationPath: "python3.12")
    return (bin, bin + "/python3.12")
  }

  private func dump(_ r: Rig, _ n: Int) -> [String: String]? {
    guard let s = try? String(contentsOfFile: r.agentDir + "-envdump.\(n)", encoding: .utf8) else { return nil }
    var out: [String: String] = [:]
    for l in s.split(separator: "\n") {
      guard let eq = l.firstIndex(of: "=") else { continue }
      out[String(l[..<eq])] = String(l[l.index(after: eq)...])
    }
    guard out["PATH"] != nil, out["HOME"] != nil else { return nil }
    return out
  }

  @Test(arguments: bothHosts)
  func mainStartsWithTheAppsPythonNamedAndFirstOnPath(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog.sh", loginExtra: ["TALOS_PYTHON": "/shell/evil/python3"]) { c in
      c.env["FAKE_ENV_DUMP"] = c.agentDir + "-envdump"
    }
    defer { r.teardown() }
    let app = try fakeApp(in: r.agentDir + "-apphome")
    defer { try? FileManager.default.removeItem(atPath: r.agentDir + "-apphome") }
    r.tuneOptions = { $0.appPython = { app.real } }
    _ = r.makeSupervisor()
    r.start()
    #expect(r.wait(10) { dump(r, 1) != nil }, "claude started")
    let e = try #require(dump(r, 1))
    #expect(e["TALOS_PYTHON"] == app.real, "named, and a login profile's value did not stand: \(e["TALOS_PYTHON"] ?? "nil")")
    #expect(e["PATH"]?.hasPrefix(front(app.bin) + ":") == true, "first on PATH: \(e["PATH"] ?? "nil")")
  }

  @Test(arguments: bothHosts)
  func mainStartsWithTheOwnersPathAndNoPythonNameWhenTheAppHasNone(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog.sh") { c in c.env["FAKE_ENV_DUMP"] = c.agentDir + "-envdump" }
    defer { r.teardown() }
    r.tuneOptions = { $0.appPython = { nil } }
    _ = r.makeSupervisor()
    r.start()
    #expect(r.wait(10) { dump(r, 1) != nil }, "claude started")
    let e = try #require(dump(r, 1))
    #expect(e["TALOS_PYTHON"] == nil)
  }

  /// The real arrangement: the Talos home is INSIDE the owner's home (where a python is normally refused), the PATH holds only the app's
  /// folder and Apple's /usr/bin, and the permission hook must be run by the app's python: its command in the session's settings names it.
  @Test(.enabled(if: Rig.hasTmux))
  func aThreadSessionGetsItAndItsHookIsRunByIt() throws {
    let r = try WorkerRig(talosHomeUnderHome: true)
    defer { r.teardown() }
    let app = try fakeApp(in: r.talosHome)
    #expect(r.talosHome.hasPrefix(r.root + "/home/"), "the Talos home is inside the home the rules wall off")
    r.env = LoginShellEnv.build(shellEnv: r.env, overrides: ["PATH": "/usr/bin"], bundledTools: nil, appBundle: nil, appPython: app.real)
    #expect(r.env["PATH"] == front(app.bin) + ":/usr/bin")
    r.makeManager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.state("trip") == "live" || r.state("trip") == "busy" }, "live: \(r.why("trip"))")
    let env = r.lines(r.envLog + ".trip")
    #expect(env.contains("TALOS_PYTHON=\(app.real)"), "\(env)")
    #expect(env.contains { $0.hasPrefix("PATH=" + front(app.bin) + ":") }, "first on PATH: \(env.filter { $0.hasPrefix("PATH=") })")
    let settings = try String(contentsOfFile: WorkerSpec.settingsPath(talosHome: r.talosHome, threadId: "trip"), encoding: .utf8)
    let json = try #require(try JSONSerialization.jsonObject(with: Data(settings.utf8)) as? [String: Any])
    let entries = (json["hooks"] as? [String: Any])?["PermissionRequest"] as? [[String: Any]]
    let cmd = try #require((entries?.first?["hooks"] as? [[String: Any]])?.first?["command"] as? String)
    let session = WorkerHook.Session(home: r.root + "/home", talosHome: r.talosHome, threadId: "trip", folder: r.agentDir, folderHooksCount: false)
    let copy = r.talosHome + "/workers/_hook/permission-relay.py"
    #expect(cmd == WorkerHook.command(.init(script: copy, python: app.real), for: session), "the hook runs on the app's python: \(cmd)")
  }

  // MARK: held when the python could not be set up and Apple's cannot stand in

  @Test(arguments: bothHosts)
  func mainIsHeldWithTheReasonWhenThePythonFailedAndNothingIsStarted(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog.sh") { c in c.env["FAKE_ENV_DUMP"] = c.agentDir + "-envdump" }
    defer { r.teardown() }
    let reason = "Talos could not set up its own python (the folder is writable by others), and this Mac has no Apple developer tools to use instead"
    r.tuneOptions = { $0.pythonHold = { _ in reason } }
    _ = r.makeSupervisor()
    r.start()
    #expect(r.wait(10) { if case .stopped(.startFailed(let why)) = r.phase() { return why == reason }; return false }, "held, with the reason: \(r.phase()) \(r.audit)")
    #expect(dump(r, 1) == nil, "claude never started")
  }

  @Test(.enabled(if: Rig.hasTmux))
  func aThreadSessionIsHeldWithTheReasonToo() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    let reason = "Talos could not set up its own python (the folder is writable by others), and this Mac has no Apple developer tools to use instead"
    r.makeManager()
    r.mgr.tune { $0.pythonHold = { _ in reason } }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.entry("trip")?.error?.detail?.contains("this Mac has no Apple developer tools") == true }, "\(r.why("trip"))")
    #expect(r.lines(r.envLog + ".trip").isEmpty, "no session was started")
  }

  // MARK: held on the environment the start really gets, after the wait

  /// No developer tools; the copy fails slowly. Start 1 is held and starts the copy again. Start 2 comes while that retry runs (status
  /// working): it waits, the retry fails, and the environment has no python: held too, with the reason, claude never started.
  @Test(arguments: bothHosts)
  func aStartDuringARetryThatFailsAgainIsHeldToo(kind: HostKind) throws {
    let w = try PythonInstallerTests.World(broken: true)
    defer { w.clean() }
    var i = w.installer()
    let base = i.run
    let runs = PyCounter()
    i.run = { argv in
      runs.bump()
      // timing-ok: the copy is slow on purpose, longer than the start's own wait
      Thread.sleep(forTimeInterval: 3.0)
      return base(argv)
    }
    let p = PythonProvision(i, waitLimit: 30)
    p.start()
    #expect(p.path == nil)  // waits for the first failure
    let r = try Rig(kind, scenario: "dev-dialog.sh") { c in c.env["FAKE_ENV_DUMP"] = c.agentDir + "-envdump" }
    defer { r.teardown() }
    r.tuneOptions = {
      $0.appPython = { p.path }
      $0.pythonHold = { env in p.hold(env: env, cltInstalled: { false }) }
    }
    _ = r.makeSupervisor()
    r.start()
    #expect(r.wait(15) { if case .stopped(.startFailed(let why)) = r.phase() { return why.contains("no Apple developer tools") }; return false }, "start 1: \(r.phase()) \(r.audit)")
    r.start()  // the owner presses Start during the retry
    #expect(r.wait(15) { if case .stopped(.startFailed(let why)) = r.phase() { return why.contains("no Apple developer tools") }; return false }, "start 2: \(r.phase()) \(r.audit)")
    #expect(runs.value >= 2, "the held start began a retry of the copy: \(runs.value) runs")
    #expect(dump(r, 1) == nil, "claude never started, with Apple's stub as python3")
  }

  /// Every start of the app looks at the copy again first. A Mac that is set up must not get a held agent out of that: the start
  /// waits and goes ahead by itself, with no second press.
  @Test(arguments: bothHosts)
  func aStartWhileTheCopyIsStillBeingLookedAtWaitsAndGoesAhead(kind: HostKind) throws {
    let w = try PythonInstallerTests.World()
    defer { w.clean() }
    #expect(w.installer().ensure() != .notBundled)  // the earlier run of the app made the copy
    var i = w.installer()
    let base = i.run
    i.run = { argv in
      // timing-ok: the look is slow on purpose, so that the start asks while it runs
      Thread.sleep(forTimeInterval: 2.0)
      return base(argv)
    }
    let p = PythonProvision(i)
    let r = try Rig(kind, scenario: "dev-dialog.sh") { c in c.env["FAKE_ENV_DUMP"] = c.agentDir + "-envdump" }
    defer { r.teardown() }
    r.tuneOptions = {
      $0.appPython = { p.path }
      $0.pythonHold = { env in p.hold(env: env, cltInstalled: { false }) }
    }
    _ = r.makeSupervisor()
    p.start()
    r.start()
    #expect(r.wait(20) { dump(r, 1) != nil }, "claude started: \(r.phase()) \(r.audit)")
    #expect(dump(r, 1)?["TALOS_PYTHON"] == w.dest + "/bin/python3.12")
    #expect(!r.audit.contains("start_failed"), "never held: \(r.audit)")
  }

  /// The wait gives up (the limit passes while the copy is still being made): held, not started without a python.
  @Test(arguments: bothHosts)
  func aWaitThatTimesOutIsHeldToo(kind: HostKind) throws {
    let w = try PythonInstallerTests.World()
    defer { w.clean() }
    var i = w.installer()
    let base = i.run
    i.run = { argv in
      // timing-ok: the copy is slow on purpose, longer than the start's own wait
      Thread.sleep(forTimeInterval: 3.0)
      return base(argv)
    }
    let p = PythonProvision(i, waitLimit: 0.3)
    p.start()
    let r = try Rig(kind, scenario: "dev-dialog.sh") { c in c.env["FAKE_ENV_DUMP"] = c.agentDir + "-envdump" }
    defer { r.teardown() }
    r.tuneOptions = {
      $0.appPython = { p.path }
      $0.pythonHold = { env in p.hold(env: env, cltInstalled: { false }) }
    }
    _ = r.makeSupervisor()
    r.start()
    #expect(r.wait(15) { if case .stopped(.startFailed(let why)) = r.phase() { return why.contains("still being set up") }; return false }, "\(r.phase()) \(r.audit)")
    #expect(dump(r, 1) == nil)
  }
}
