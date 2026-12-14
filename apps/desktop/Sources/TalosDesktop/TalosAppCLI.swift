import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Runs the owner's own `talos-app` CLI (the bridge's command line) as our child: `devices`, `devices revoke <id>`.
/// Argument vectors only, never a shell. The same command the crash-loop post uses (`talos_app_command` in desktop.json,
/// else `talos-app` on the login PATH).
enum TalosAppCLI {
  struct Resolved {
    var command: [String]
    var env: [String: String]
  }

  /// Blocks (up to 5 s for the login shell); call off the main thread.
  static func resolve(config: DesktopConfig) -> Resolved? {
    let probe = LiveSystem()
    let env = LoginShellEnv.build(shellEnv: probe.loginShellEnv() ?? ProcessInfo.processInfo.environment, overrides: config.env)
    let home = NSHomeDirectory()
    if !config.talosAppCommand.isEmpty {
      // The typed command must be runnable as written; nil means "not found", never a green row that fails at exec.
      guard
        let cmd = TalosAppLocator.runnable(
          config.talosAppCommand, searchPath: env["PATH"], home: home, isExecutable: FileManager.default.isExecutableFile)
      else { return nil }
      return Resolved(command: cmd, env: env)
    }
    if let t = LoginShellEnv.which("talos-app", path: env["PATH"], isExecutable: FileManager.default.isExecutableFile) {
      return Resolved(command: [t], env: env)
    }
    // Not on the PATH (on a fresh checkout it is a shell alias): ask the agent folder's .mcp.json (audit D7).
    let mcp = FileManager.default.contents(atPath: config.expandedAgentDir(home: home) + "/.mcp.json")
    guard
      let f = TalosAppLocator.fromMcpJson(
        mcp, searchPath: env["PATH"], home: home, isExecutable: FileManager.default.isExecutableFile,
        fileExists: { FileManager.default.fileExists(atPath: $0) })
    else { return nil }
    return Resolved(command: f.command, env: f.env.merging(env) { _, mine in mine })
  }

  struct Output {
    var status: Int32
    var text: String
  }

  /// The owner-only commands (`devices`, `devices revoke`) refuse unless stdin and stdout are a terminal, so the child gets a
  /// pty, the way Pairing.swift gives `enroll` one. Output comes back through the pty's master side (lines end in \r\n). nil when
  /// nothing ran or the time limit ran out (`outcome` tells which).
  static func run(_ r: Resolved, _ args: [String], timeout: Double = 30) -> Output? {
    if case .finished(let status, let text) = outcome(r, args, timeout: timeout) { return Output(status: status, text: text) }
    return nil
  }

  /// `run` with its three endings kept apart. The child leads its own process group and the whole group ends at the time limit.
  static func outcome(_ r: Resolved, _ args: [String], timeout: Double = 30) -> PtyRunner.Outcome {
    PtyRunner.run(r.command + args, env: r.env, timeout: timeout)
  }
}
