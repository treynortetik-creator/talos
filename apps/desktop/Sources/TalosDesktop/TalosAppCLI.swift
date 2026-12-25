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

  /// The folder Main was launched in, set by the supervisor controller (nil until one runs).
  nonisolated(unsafe) static var launchedAgentDir: @Sendable () -> String? = { nil }

  /// What `OwnerCli` needs for this Mac: the owner's Talos home as desktop.json's `env` and the app's own environment give it.
  /// `login` is the login shell's environment read for it (nil: it could not be read), so a caller never starts the shell twice.
  static func ownerInputs(config: DesktopConfig) -> (inputs: OwnerCli.Inputs, login: [String: String]?) {
    let process = ProcessInfo.processInfo.environment
    let home = NSHomeDirectory()
    let login = LiveSystem().loginShellEnv()  // blocks up to 5 s: callers are off the main thread
    let inputs = OwnerCli.Inputs(
      home: home, talosHome: SupervisorController.talosHome(cfg: config, env: process), agentDir: config.expandedAgentDir(home: home),
      processEnv: process, extraUnsafe: [launchedAgentDir()].compactMap { $0 }, loginPath: login?["PATH"])
    return (inputs, login)
  }

  /// For a call that carries a secret (the Slack bot token): only `OwnerCli`'s answer, never the lookup above.
  static func owner(config: DesktopConfig) -> OwnerCli.Result { OwnerCli.resolve(ownerInputs(config: config).inputs) }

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
