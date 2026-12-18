import Foundation

/// Finds the `talos-app` command line when it is not an executable on the login PATH (audit D7). On a fresh checkout
/// `talos-app` is a shell alias (`docs/SETUP.md`), which `which` can never see. What always exists is the agent folder's
/// `.mcp.json`: its `talos-app` entry names the bridge folder (`bun run --cwd <bridge folder> --silent src/server.ts`, or the newer
/// `bun --no-env-file --config=<bridge folder>/bunfig.toml <bridge folder>/src/server.ts`), and `<bridge folder>/src/cli.ts`
/// is the same CLI the alias runs. Pure: the file system is passed in.
private extension String {
  /// The folder above this path's last component (`/a/b/src` becomes `/a/b`).
  func dropLastComponent() -> String { (self as NSString).deletingLastPathComponent }
}

public enum TalosAppLocator {
  public struct Found: Equatable, Sendable {
    public var command: [String]
    /// The entry's own `env` (TALOS_APP_HOME). The owner's desktop.json `env` still wins.
    public var env: [String: String]
  }

  /// `data` is the agent folder's `.mcp.json`. nil when there is no usable `talos-app` entry, no bridge folder in it, no `src/cli.ts`
  /// there, or no `bun` to run it.
  public static func fromMcpJson(
    _ data: Data?, searchPath: String?, home: String, isExecutable: (String) -> Bool, fileExists: (String) -> Bool
  ) -> Found? {
    guard let data, let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let servers = root["mcpServers"] as? [String: Any], let entry = servers["talos-app"] as? [String: Any],
      let command = entry["command"] as? String, !command.isEmpty, let args = entry["args"] as? [String]
    else { return nil }
    // the bridge folder: the older entry's `--cwd <folder>`, or the newer one's script (`bun --no-env-file --config=<folder>/bunfig.toml
    // <folder>/src/server.ts`, which has no `--cwd`: bun then keeps the folder it was started in)
    let bridgeDir: String
    if let cwdAt = args.firstIndex(of: "--cwd"), cwdAt + 1 < args.count {
      bridgeDir = PathUtil.expandTilde(args[cwdAt + 1], home: home)
    } else if let script = args.first(where: { $0.hasSuffix("/src/server.ts") }) {
      bridgeDir = (PathUtil.expandTilde(script, home: home) as NSString).deletingLastPathComponent.dropLastComponent()
    } else {
      return nil
    }
    let cli = bridgeDir + "/src/cli.ts"
    guard fileExists(cli) else { return nil }
    guard let runner = findProgram(command, searchPath: searchPath, home: home, isExecutable: isExecutable) else { return nil }
    var env: [String: String] = [:]
    for (k, v) in (entry["env"] as? [String: Any]) ?? [:] { if let s = v as? String { env[k] = s } }
    return Found(command: [runner, "run", cli], env: env)
  }

  /// The second line of the wrapper `apps/bridge/scripts/install.sh` writes (its `WRAPPER_MARK`).
  public static let installerWrapperMark = "# talos-app-wrapper (written by apps/bridge/scripts/install.sh)"

  /// What an installer wrapper runs: its `BUN='<path>'` line and the `exec "$BUN" --no-env-file run '<cli.ts>' "$@"` line, both single-quoted by the
  /// installer's `shq` (a quote inside becomes `'\''`). nil for any other shape, so a marked file that is not the installer's own form is never run.
  public static func wrapperTargets(_ text: String) -> (bun: String, cli: String)? {
    func unquote(_ s: Substring) -> String? {
      var out = ""
      var i = s.startIndex
      var open = false
      while i < s.endIndex {
        let c = s[i]
        if c == "'" { open.toggle() } else if open { out.append(c) } else if c == "\\", s.index(after: i) < s.endIndex, s[s.index(after: i)] == "'" {
          out.append("'")
          i = s.index(after: i)
        } else { return nil }
        i = s.index(after: i)
      }
      return open || out.isEmpty ? nil : out
    }
    var bun: String?
    var cli: String?
    for raw in text.split(separator: "\n", omittingEmptySubsequences: false) {
      let line = raw.trimmingCharacters(in: .whitespaces)
      if bun == nil, line.hasPrefix("BUN=") { bun = unquote(line.dropFirst(4)) }
      let head = "exec \"$BUN\" --no-env-file run "
      if cli == nil, line.hasPrefix(head), line.hasSuffix(" \"$@\"") {
        cli = unquote(line.dropFirst(head.count).dropLast(" \"$@\"".count))
      }
    }
    guard let bun, let cli, bun.hasPrefix("/"), cli.hasPrefix("/") else { return nil }
    return (bun, cli)
  }

  /// The wrapper the installer put at `~/.local/bin/talos-app`, for a standard install whose `talos_app_command` is empty and whose
  /// login PATH does not list that folder. It is a fixed path under the owner's home, never read from desktop.json or the agent folder,
  /// and only taken when the file is executable and its second line is the installer's mark (a file of that name the installer did not
  /// write is left alone, as install.sh itself does). nil otherwise.
  public static func installerWrapper(home: String, readFile: (String) -> Data?, isExecutable: (String) -> Bool) -> String? {
    let path = home + "/.local/bin/talos-app"
    guard isExecutable(path), let data = readFile(path), let text = String(data: data.prefix(4096), encoding: .utf8) else { return nil }
    let lines = text.split(separator: "\n", maxSplits: 2, omittingEmptySubsequences: false)
    guard lines.count >= 2, lines[1] == installerWrapperMark else { return nil }
    return path
  }

  /// An absolute path for a program name: `~` expanded, a bare name looked up on the login PATH and the usual install
  /// folders. The processes we start (`Process`, SwiftTerm's execve) do no PATH search of their own, so `bun run ...` typed
  /// in Settings must be resolved here (audit review: it threw "bun doesn't exist").
  public static func findProgram(_ name: String, searchPath: String?, home: String, isExecutable: (String) -> Bool) -> String? {
    let n = PathUtil.expandTilde(name, home: home)
    if n.contains("/") { return isExecutable(n) ? n : nil }
    return LoginShellEnv.which(n, path: searchPath, isExecutable: isExecutable)
      ?? ["\(home)/.bun/bin", "/opt/homebrew/bin", "/usr/local/bin"].map { "\($0)/\(n)" }.first(where: isExecutable)
      ?? BundledTools.dir.map { "\($0)/\(n)" }.flatMap { isExecutable($0) ? $0 : nil }
  }

  /// The folders tmux is looked in after the PATH it was given: Homebrew's two, then the two the no-admin route puts it in
  /// (`install.sh` prints it; docs/MAC-SECOND-USER-RUN-SHEET.md): `~/.local/bin` and micromamba's `~/.local/talos-tmux/bin`.
  /// An app started from Finder or at login has a bare PATH (/usr/bin:/bin:...) that holds none of them.
  public static func tmuxFolders(home: String, bundled: String? = BundledTools.dir) -> [String] {
    ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin", "\(home)/.local/talos-tmux/bin"] + (bundled.map { [$0] } ?? [])
  }

  /// The first tmux on `envPath`, then in `tmuxFolders`. Whether it is new enough is the caller's question.
  public static func findTmux(envPath: String?, home: String, bundled: String? = BundledTools.dir, isExecutable: (String) -> Bool) -> String? {
    let path = ([envPath ?? ""] + tmuxFolders(home: home, bundled: bundled)).filter { !$0.isEmpty }.joined(separator: ":")
    return LoginShellEnv.which("tmux", path: path, isExecutable: isExecutable)
  }

  /// The owner's typed command made runnable: first word resolved by `findProgram`, `~` expanded in the rest. nil when the
  /// program can't be found, so callers say so instead of failing at exec.
  public static func runnable(_ command: [String], searchPath: String?, home: String, isExecutable: (String) -> Bool) -> [String]? {
    guard let first = command.first,
      let program = findProgram(first, searchPath: searchPath, home: home, isExecutable: isExecutable)
    else { return nil }
    return [program] + command.dropFirst().map { PathUtil.expandTilde($0, home: home) }
  }

  /// One plain sentence for when nothing is found, naming the Settings field (audit D7).
  public static let notFoundMessage =
    "Talos couldn't find the talos-app command. Open \(MacSettingsText.connectionPath) and fill in “talos-app command”, "
    + "for example: bun run /path/to/talos-app/apps/bridge/src/cli.ts (the first word is looked up on your PATH)"

  /// Settings stores the command as one line; desktop.json stores an argument list. Quotes group words with spaces.
  public static func parseCommandLine(_ s: String) -> [String] {
    var out: [String] = []
    var cur = ""
    var quote: Character?
    var has = false
    for ch in s {
      if let q = quote {
        if ch == q { quote = nil } else { cur.append(ch) }
      } else if ch == "\"" || ch == "'" {
        quote = ch
        has = true
      } else if ch == " " || ch == "\t" {
        if has || !cur.isEmpty { out.append(cur) }
        cur = ""
        has = false
      } else {
        cur.append(ch)
      }
    }
    if has || !cur.isEmpty { out.append(cur) }
    return out
  }

  public static func formatCommandLine(_ a: [String]) -> String {
    a.map { $0.contains(" ") || $0.isEmpty ? "\"\($0)\"" : $0 }.joined(separator: " ")
  }
}
