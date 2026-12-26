import Foundation
import TalosDesktopCore

/// What the setup's Claude Code check shares with a start of Main: the launch environment and the claude lookup.
extension Supervisor {
  /// The environment a start of Main gets: the login shell's (or the app's own when it cannot be read), with `desktop.json` `env` on top.
  /// One function for a start and for the setup's Claude Code check, so both see the same PATH.
  static func launchEnvironment(
    login: [String: String]?, overrides: [String: String], appPython: String? = BundledPython.current
  ) -> [String: String] {
    LoginShellEnv.build(shellEnv: login ?? ProcessInfo.processInfo.environment, overrides: overrides, appPython: appPython)
  }

  /// The environment a start would get and the `claude` it would run, for the setup's Claude Code check (the same code as a start: the
  /// same login environment, `desktop.json` env and `claude_path`). Never on the supervisor's queue: it waits for the login shell
  /// (5 s at most) and reads the config by lock. Call off the main thread.
  public func mainClaudeContext() -> (env: [String: String], claude: String?) {
    let cfg = currentConfig()
    let env = Self.launchEnvironment(login: probe.loginShellEnv(), overrides: cfg.env, appPython: options.appPython())
    return (env, MainClaude.find(claudePath: cfg.claudePath, home: options.home, env: env, isExecutable: probe.isExecutable))
  }
}
