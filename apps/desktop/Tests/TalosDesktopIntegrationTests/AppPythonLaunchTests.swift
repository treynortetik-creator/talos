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
}
