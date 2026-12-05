import Foundation
import TalosDesktopCore

extension WorkerManager {
  /// The launch source for a `desktop.json`: the folder, claude path and permission flag. The claude is `MainClaude`'s, the one lookup Main
  /// and setup use; the app's tick and the update check both build it here.
  public static func makeLaunchSource(
    _ cfg: DesktopConfig, loginEnv: [String: String], home: String, isExecutable: (String) -> Bool = FileManager.default.isExecutableFile
  ) -> LaunchSource {
    var s = LaunchSource(
      agentDir: cfg.expandedAgentDir(home: home),
      claudePath: MainClaude.forThreads(claudePath: cfg.claudePath, home: home, env: loginEnv, isExecutable: isExecutable),
      permissionFlag: MainArgs.bypassFlag(cfg.args), mainArgs: cfg.args)
    s.claudeAuto = cfg.claudePath == "auto" || cfg.claudePath == "claude"
    return s
  }
}
