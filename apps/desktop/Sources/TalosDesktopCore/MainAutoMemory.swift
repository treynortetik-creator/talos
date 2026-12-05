import Foundation

/// Main's Claude Code auto-memory, as the settings every thread session gets, so a thread has Main's one memory and no second one. The
/// Swift twin of apps/bridge/src/supervisor/main-auto-memory.ts, rule for rule (swift-parity.test.ts pins the constants):
/// - Main's settings in Claude Code's order: its own `--settings` (inline JSON, or a file relative to its folder), then the agent folder's
///   local, project and the user's `settings.json`. A scope Main's `--setting-sources` leaves out (or `--restricted`, or
///   `CLAUDE_CODE_RESTRICTED`) is skipped. The first file that sets a key wins.
/// - `autoMemoryEnabled: false` gives just that. Otherwise `autoMemoryEnabled: true` plus `autoMemoryDirectory`, always absolute:
///   Main's own value (`~/x` is under the home folder; a bare `~`, an empty value and the project settings' value count as unset, as
///   Claude Code reads them), else Claude Code's default `<claudeDir>/projects/<slug of the project folder>/memory`.
/// - nil when the folder cannot be told: a relative value, or a project name longer than `slugMax`.
public struct MainAutoMemory: Equatable, Sendable {
  public var enabled: Bool
  public var directory: String?

  /// Claude Code cuts a long project name with a hash it does not publish: a longer slug is not derived.
  public static let slugMax = 200

  /// What the resolver needs from the disk, so the logic itself is pure and a test passes its own.
  public struct Disk: Sendable {
    /// A settings file's text; nil when it is missing or not a readable file.
    public var read: @Sendable (String) -> String?
    /// A path with its links followed; nil when it does not exist (the name it was given is kept).
    public var real: @Sendable (String) -> String?
    /// The folder Claude Code names Main's project after (`projectFolder`).
    public var projectFolder: @Sendable (String) -> String

    public init(
      read: @escaping @Sendable (String) -> String?, real: @escaping @Sendable (String) -> String?,
      projectFolder: @escaping @Sendable (String) -> String
    ) {
      self.read = read
      self.real = real
      self.projectFolder = projectFolder
    }

    public static let live = Disk(
      read: { MainOwnSettings.regularFile($0).map { String(decoding: $0, as: UTF8.self) } },
      real: { MainOwnSettings.real($0) },
      projectFolder: { MainAutoMemory.projectFolder($0) })
  }

  /// Claude Code names a project folder after the working folder, every UTF-16 code unit that is not an ASCII letter or digit as `-`
  /// (as the TypeScript regex does: a character outside the BMP is two).
  public static func slug(_ folder: String) -> String {
    String(decoding: folder.utf16.map { u in
      (u >= 0x30 && u <= 0x39) || (u >= 0x41 && u <= 0x5A) || (u >= 0x61 && u <= 0x7A) ? u : 0x2D
    }, as: UTF16.self)
  }

  /// Node's `path.join` for these paths: joined with `/`, then `.` and `..` taken out and repeated slashes folded; a trailing slash stays.
  static func join(_ parts: String...) -> String {
    let nonEmpty = parts.filter { !$0.isEmpty }
    guard !nonEmpty.isEmpty else { return "." }
    let joined = nonEmpty.joined(separator: "/")
    let absolute = joined.hasPrefix("/")
    var out: [Substring] = []
    for c in joined.split(separator: "/", omittingEmptySubsequences: true) {
      if c == "." { continue }
      if c == ".." {
        if let last = out.last, last != ".." { out.removeLast() } else if !absolute { out.append(c) }
        continue
      }
      out.append(c)
    }
    var s = (absolute ? "/" : "") + out.joined(separator: "/")
    if s.isEmpty { s = "." }
    if joined.hasSuffix("/"), !s.hasSuffix("/") { s += "/" }
    return s
  }

  private static let jsTrim = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}"))

  private static func object(_ text: String) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
  }

  /// Main's own `--settings` (inline, or a file relative to its folder); nil when it has none or it cannot be read.
  private static func flagSettings(_ args: [String], folder: String, disk: Disk) -> [String: Any]? {
    guard let v = MainArgs.lastValue(args, "--settings") else { return nil }
    let t = v.trimmingCharacters(in: jsTrim)
    if t.hasPrefix("{"), t.hasSuffix("}") { return object(t) }
    return disk.read(v.hasPrefix("/") ? v : join(folder, v)).flatMap(object)
  }

  private static func isBool(_ v: Any?) -> Bool? {
    guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }

  private static func envOn(_ v: String?) -> Bool {
    guard let v else { return false }
    return ["1", "true", "yes", "on"].contains(v.trimmingCharacters(in: jsTrim).lowercased())
  }

  /// The scopes Main loads: none in restricted mode, else its `--setting-sources`, nil (all) when it names none.
  private static func sources(_ args: [String], _ env: [String: String]) -> Set<MainArgs.Source>? {
    if envOn(env["CLAUDE_CODE_RESTRICTED"]) { return [] }
    return MainArgs.settingSources(args)
  }

  public static func resolve(
    claudeDir: String, agentDir: String, home: String, args: [String] = [], env: [String: String] = [:], disk: Disk = .live
  ) -> MainAutoMemory? {
    let folder = disk.real(agentDir) ?? agentDir
    let sources = sources(args, env)
    func loads(_ s: MainArgs.Source) -> Bool { sources.map { $0.contains(s) } ?? true }
    // each file with whether its autoMemoryDirectory counts (Claude Code ignores that key in the project's settings)
    var files: [([String: Any]?, Bool)] = [(flagSettings(args, folder: folder, disk: disk), true)]
    for (scope, name) in [(MainArgs.Source.local, "settings.local.json"), (.project, "settings.json"), (.user, "")] {
      guard loads(scope) else { files.append((nil, false)); continue }
      let path = scope == .user ? join(claudeDir, "settings.json") : join(folder, ".claude", name)
      files.append((disk.read(path).flatMap(object), scope != .project))
    }
    var enabled: Bool?
    var dir: String?
    for (j, dirOk) in files {
      guard let j else { continue }
      if enabled == nil, let b = isBool(j["autoMemoryEnabled"]) { enabled = b }
      if dirOk, dir == nil, let d = j["autoMemoryDirectory"] as? String, d != "", d != "~" { dir = d }
    }
    if enabled == false { return MainAutoMemory(enabled: false, directory: nil) }
    if let dir {
      let abs = dir.hasPrefix("~/") ? join(home, String(dir.dropFirst(1))) : dir
      return abs.hasPrefix("/") ? MainAutoMemory(enabled: true, directory: abs) : nil
    }
    let project = disk.projectFolder(folder)
    let s = slug(disk.real(project) ?? project)
    return s.utf16.count > slugMax ? nil : MainAutoMemory(enabled: true, directory: join(claudeDir, "projects", s, "memory"))
  }

  /// The folder Claude Code names Main's project after: the git repo root of its working folder, for a linked worktree the main
  /// checkout's root, else the folder itself. A submodule or a separate-git-dir repo is named after itself.
  static func projectFolder(_ folder: String) -> String {
    let g = WorkerHook.gitRoots(of: folder)
    guard g.problem == nil, let top = g.roots.first else { return folder }
    guard let text = MainOwnSettings.regularFile(top + "/.git").map({ String(decoding: $0, as: UTF8.self).trimmingCharacters(in: jsTrim) }),
      text.hasPrefix("gitdir:")
    else { return top }
    let gitdir = WorkerHook.lexicalPath(
      WorkerHook.pointer(String(text.dropFirst("gitdir:".count)), from: top) ?? "")
    let commonFile = gitdir + "/commondir"
    guard gitdir != "/", let c = MainOwnSettings.regularFile(commonFile).map({ String(decoding: $0, as: UTF8.self).trimmingCharacters(in: jsTrim) }),
      !c.isEmpty
    else { return top }
    let u = WorkerHook.lexicalPath(c.hasPrefix("/") ? c : gitdir + "/" + c)
    return (u as NSString).lastPathComponent == ".git" ? (u as NSString).deletingLastPathComponent : u
  }

  /// The settings keys, as the TypeScript twin writes them (`Object.assign(settings, autoMemory)`).
  public var settingsKeys: [String: Any] {
    var out: [String: Any] = ["autoMemoryEnabled": enabled]
    if let directory { out["autoMemoryDirectory"] = directory }
    return out
  }
}

/// The owner's "continue at the usage limit" switch (config.json `auto_continue_at_limit`), read again at every start: what a boolean
/// there says, else the default (on, packages/protocol AUTO_CONTINUE_AT_LIMIT_DEFAULT) for an absent or junk value or an unreadable file.
/// Every session's settings carry it, true or false, as Claude Code's own `autoContinueAtUsageLimit`: a missing key reads as on.
public enum AutoContinueAtLimit {
  public static let defaultOn = true
  public static let settingsKey = "autoContinueAtUsageLimit"
  public static func on(configJSON: Data?) -> Bool {
    guard let d = configJSON, let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
      let n = root["auto_continue_at_limit"] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID()
    else { return defaultOn }
    return n.boolValue
  }
}
