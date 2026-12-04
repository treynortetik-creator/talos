import Foundation
import TalosDesktopCore

/// A script that asks `command -v claude` (the clone's install.sh) must see the claude the agent will launch, without changing which
/// python3, git or node any script finds. When the PATH's own first claude is not that one, a private folder holding only a link named
/// `claude` goes first on the PATH of that script run; otherwise nothing changes.
public enum ClaudeShim {
  public static func apply(
    to env: [String: String], claude: String?, dir: String, isExecutable: (String) -> Bool = FileManager.default.isExecutableFile
  ) -> [String: String] {
    guard let claude, claude.hasPrefix("/") else { return env }
    if LoginShellEnv.which("claude", path: env["PATH"], isExecutable: isExecutable) == claude { return env }
    let fm = FileManager.default
    do {
      try fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let link = dir + "/claude"
      try? fm.removeItem(atPath: link)
      try fm.createSymbolicLink(atPath: link, withDestinationPath: claude)
    } catch { return env }
    var e = env
    e["PATH"] = dir + ":" + (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
    return e
  }
}
