import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// The pieces the setup uses around Claude Code: the supervisor's phase as the pairing block reads it, the one claude lookup shared with a
/// start of Main, the process group that ends with its command, and the PATH of install.sh.
@Suite("Claude setup wiring")
struct ClaudeSetupWiringTests {
  @Test func theSetupsClaudeAndAStartOfMainAreOneLookup() throws {
    let root = NSTemporaryDirectory() + "talos-same-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: root) }
    let fm = FileManager.default
    for d in ["/home/.local/bin", "/pinned", "/state"] { try fm.createDirectory(atPath: root + d, withIntermediateDirectories: true) }
    for p in ["/home/.local/bin/claude", "/pinned/claude"] {
      fm.createFile(atPath: root + p, contents: Data("#!/bin/sh\necho '2.1.400 (Claude Code)'\n".utf8), attributes: [.posixPermissions: 0o755])
    }
    let home = root + "/home"
    // one config: desktop.json pins a PATH of its own and leaves claude_path on auto
    var c = DesktopConfig.defaults
    c.claudePath = "auto"
    c.env = ["PATH": root + "/pinned:/usr/bin:/bin"]
    let configPath = root + "/state/desktop.json"
    try ConfigFile.save(c, to: configPath)
    let sup = Supervisor(
      options: Supervisor.Options(name: "agent", configPath: configPath, home: home, talosAppHome: root + "/state", auditLogPath: root + "/state/log"),
      host: SwiftTermPtyHost(), probe: LiveSystem(loginEnv: { ["PATH": "/usr/bin:/bin", "HOME": home] }))
    let ctx = sup.mainClaudeContext()
    #expect(ctx.env["PATH"]?.hasPrefix(root + "/pinned") == true, "desktop.json's PATH is in the environment the check uses")
    let viaStart = sup.whichClaude(env: ctx.env)
    let viaUpgrader = ClaudeUpgrader(supervisor: sup, installer: nil).findClaude()
    #expect(viaStart == home + "/.local/bin/claude")
    #expect(viaUpgrader == viaStart && ctx.claude == viaStart, "the setup checks the exact binary Main would start")
    // with a claude_path of its own, both follow it
    c.claudePath = root + "/pinned/claude"
    try ConfigFile.save(c, to: configPath)
    let sup2 = Supervisor(
      options: Supervisor.Options(name: "agent2", configPath: configPath, home: home, talosAppHome: root + "/state", auditLogPath: root + "/state/log"),
      host: SwiftTermPtyHost(), probe: LiveSystem(loginEnv: { ["PATH": "/usr/bin:/bin", "HOME": home] }))
    let ctx2 = sup2.mainClaudeContext()
    #expect(sup2.whichClaude(env: ctx2.env) == root + "/pinned/claude")
    #expect(ClaudeUpgrader(supervisor: sup2, installer: nil).findClaude() == root + "/pinned/claude")
  }

  @Test func theCommandsGroupEndsWithItEvenOnANormalExit() throws {
    // the shell exits at once but leaves a sleeping child holding the output open: the group is ended, the run does not wait 30 s
    let marker = NSTemporaryDirectory() + "talos-straggler-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: marker) }
    let t0 = Date()
    let r = ProcessRunner.run(["/bin/sh", "-c", "sleep 30 & echo $! > \(marker)"], timeout: 20, killGroup: true)
    #expect(r.ok && !r.timedOut)
    #expect(Date().timeIntervalSince(t0) < 10, "did not wait for the straggler")
    let pid = Int32(try String(contentsOfFile: marker, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    #expect(pid > 0)
    usleep(300_000)
    #expect(kill(pid, 0) != 0, "the straggler is gone")
  }

  @Test func theGroupRunCapturesOutputAndTheExitStatus() {
    let r = ProcessRunner.run(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"], timeout: 10, killGroup: true)
    #expect(r.status == 3 && r.out == "out\n" && r.err == "err\n" && !r.timedOut)
    let cwd = ProcessRunner.run(["/bin/pwd"], cwd: "/tmp", timeout: 10, killGroup: true)
    #expect(cwd.out.hasSuffix("tmp\n"))
    let missing = ProcessRunner.run(["/nonexistent/program"], timeout: 5, killGroup: true)
    #expect(!missing.ok)
  }

  @Test func installShSeesTheAgentsClaudeAndNothingElseChanges() throws {
    let root = NSTemporaryDirectory() + "talos-shim-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: root) }
    let fm = FileManager.default
    for d in ["/old", "/new", "/py"] { try fm.createDirectory(atPath: root + d, withIntermediateDirectories: true) }
    for p in ["/old/claude", "/new/claude", "/py/python3"] { fm.createFile(atPath: root + p, contents: Data("#!/bin/sh\n".utf8), attributes: [.posixPermissions: 0o755]) }
    let env = ["PATH": "\(root)/old:\(root)/py:/usr/bin"]
    let shimmed = ClaudeShim.apply(to: env, claude: root + "/new/claude", dir: root + "/shim")
    #expect(shimmed["PATH"] == "\(root)/shim:\(root)/old:\(root)/py:/usr/bin")
    #expect(LoginShellEnv.which("claude", path: shimmed["PATH"], isExecutable: fm.isExecutableFile) == root + "/shim/claude")
    #expect(try fm.destinationOfSymbolicLink(atPath: root + "/shim/claude") == root + "/new/claude")
    #expect(LoginShellEnv.which("python3", path: shimmed["PATH"], isExecutable: fm.isExecutableFile) == root + "/py/python3", "python3 is untouched")
    // already first: nothing is made
    let same = ClaudeShim.apply(to: ["PATH": "\(root)/new:/usr/bin"], claude: root + "/new/claude", dir: root + "/shim2")
    #expect(same["PATH"] == "\(root)/new:/usr/bin" && !fm.fileExists(atPath: root + "/shim2"))
    #expect(ClaudeShim.apply(to: env, claude: nil, dir: root + "/shim3") == env)
  }
}
