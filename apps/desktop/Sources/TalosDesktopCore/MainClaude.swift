import Foundation

/// Where the agent's `claude` is: THE one lookup, used by the supervisor when it starts Main and by every setup step that checks, updates
/// or installs Claude Code, so they always name the same program. Only claude is looked up with `~/.local/bin` first (where Claude
/// Code's own installer and `claude update` put the current one); no other program on the PATH is affected.
public enum MainClaude {
  /// `claudePath` is `desktop.json` `claude_path` ("auto" or a name or path). `env` is the environment Main would get (its PATH, and its
  /// HOME for `~/.local/bin`); `home` is the fallback when HOME is not in it. nil when there is none.
  public static func find(claudePath: String, home: String, env: [String: String], isExecutable: (String) -> Bool) -> String? {
    let raw = claudePath == "auto" ? "claude" : PathUtil.expandTilde(claudePath, home: home)
    if raw == "claude" {
      let local = (env["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? home) + "/.local/bin/claude"
      if isExecutable(local) { return local }
    }
    return LoginShellEnv.which(raw, path: env["PATH"], isExecutable: isExecutable)
  }
}
