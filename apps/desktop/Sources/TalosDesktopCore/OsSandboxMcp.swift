import Foundation

/// The MCP file of a locked session (the OS sandbox, OsSandbox.swift; the twin of apps/bridge/src/guards/os-sandbox-mcp.ts and
/// supervisor/locked-mcp.ts). With the lock on, Main and every thread start with `--strict-mcp-config` and an MCP file Talos writes itself, in a
/// place a session can neither read nor write (the Talos home's `guards` folder): the owner's own servers (user, local, approved project, plugin)
/// and `talos-app`, each one checked by `OsSandboxMcpHarden`. A server that fails the check is left out and named; the start goes ahead. The start
/// is refused only for a `talos-app` entry that is not Talos's own, a file or folder that cannot be written (or has a link in the way), a `.git`
/// pointer that cannot be followed, or a config.json that cannot be read (Talos then cannot tell which folders other sessions can write).
///
/// Warnings and audit lines name a server and say what kind of thing was wrong, never a command, an argument or an environment value.
public enum OsSandboxMcp {
  private typealias P = OsSandboxPaths

  public struct Failure: Error, Equatable, CustomStringConvertible {
    public let message: String
    public init(message: String) { self.message = message }
    public var description: String { message }
  }

  /// Main's locked MCP file, and the launcher every locked stdio server runs through (both in the Talos home).
  public static func mainPath(talosHome: String) -> String { talosHome + "/guards/main-mcp.json" }
  public static func workerPath(talosHome: String, threadId: String) -> String { talosHome + "/guards/worker-mcp/\(threadId).json" }
  public static func launcherPath(talosHome: String) -> String { talosHome + "/guards/mcp-launch.sh" }
  /// The temp folder every locked stdio server gets as TMPDIR: Talos's own (0700, in the guards folder), outside every folder a session can write.
  public static func tmpPath(talosHome: String) -> String { talosHome + "/guards/mcp-tmp" }

  // MARK: Claude Code's config file

  /// The global config file Claude Code reads (2.1.322): `<legacyDir>/.config.json` when that is a non-empty regular file (the older name; legacyDir
  /// is CLAUDE_CONFIG_DIR or `~/.claude`), else `<configHome>/.claude.json` (configHome is CLAUDE_CONFIG_DIR when set, else the home folder).
  public static func claudeConfigFile(configHome: String, legacyDir: String?) -> String {
    func trim(_ p: String) -> String {
      var d = p
      while d.count > 1, d.hasSuffix("/") { d.removeLast() }
      return d
    }
    if let legacyDir, !legacyDir.isEmpty {
      let legacy = trim(legacyDir) + "/.config.json"
      var st = stat()
      if stat(legacy, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size > 0 { return legacy }
    }
    let h = trim(configHome)
    return (h == "/" ? "" : h) + "/.claude.json"
  }

  // MARK: the folder's project keys

  /// How the owner fixes a refusal about the thread folder: the same words on both sides.
  static let fix = "remove it or move this thread's folder"

  private static func smallText(_ p: String) -> String? {
    WorkerHook.readSmall(p, cap: 4096).flatMap { String(data: $0, encoding: .utf8) }
  }

  private static func realFolder(_ p: String) -> String? {
    guard let r = realpath(p, nil) else { return nil }
    defer { free(r) }
    return String(cString: r)
  }

  private static func oddPath(_ s: String) -> Bool {
    s.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F || $0.value == 0x2028 || $0.value == 0x2029 }
  }

  /// A worktree's `.git` file to the folders Claude Code could take as the canonical root, read the way it reads them: the whole trimmed text after
  /// `gitdir:`, resolved lexically against the folder, then `commondir` against that. Both must already be what they resolve to (no link on the way).
  /// Both the common folder and its parent are returned (more than Claude Code loads is safe). nil when any of it cannot be followed.
  private static func canonical(of root: String, dotGit: String) -> [String]? {
    guard let text = smallText(dotGit)?.trimmingCharacters(in: .whitespacesAndNewlines), text.hasPrefix("gitdir:") else { return nil }
    let gitdirText = String(text.dropFirst("gitdir:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
    if gitdirText.isEmpty || oddPath(gitdirText) { return nil }
    let g = P.resolve(root, gitdirText)
    guard realFolder(g) == g else { return nil }
    var u = g
    var st = stat()
    if lstat(g + "/commondir", &st) == 0 {
      guard let c = smallText(g + "/commondir")?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty, !oddPath(c) else { return nil }
      u = P.resolve(g, c)
      guard realFolder(u) == u else { return nil }
    }
    let up = (u as NSString).deletingLastPathComponent
    var out: [String] = []
    for x in [(u as NSString).lastPathComponent == ".git" ? up : u, u, up] where !out.contains(x) { out.append(x) }
    return out
  }

  /// The repo roots whose `.claude/settings.local.json` Claude Code loads for a session in `folder`: the nearest folder at or above it that holds
  /// `.git`, and, when that `.git` is a worktree's FILE, the canonical root it leads to (`gitdir:`, then that folder's `commondir`: the main
  /// checkout). A `.git` that is a link, or a pointer that cannot be followed, is a problem (the start is refused), never guessed past.
  public static func gitRoots(_ folder: String) -> (roots: [String], problem: String?) {
    guard var d = realFolder(folder) else { return ([], nil) }
    while true {
      let dotGit = d + "/.git"
      var st = stat()
      if lstat(dotGit, &st) == 0 {
        switch st.st_mode & S_IFMT {
        case S_IFLNK: return ([], "\(dotGit) is a link: \(fix)")
        case S_IFDIR: return ([d], nil)
        case S_IFREG:
          guard let common = canonical(of: d, dotGit: dotGit) else { return ([], "\(dotGit) names a repository that cannot be followed: \(fix)") }
          var roots = [d]
          for c in common where !roots.contains(c) { roots.append(c) }
          return (roots, nil)
        default: break
        }
      }
      let up = (d as NSString).deletingLastPathComponent
      if up == d || up.isEmpty { return ([], nil) }
      d = up
    }
  }

  /// The keys Claude Code files a folder's local settings under: the folder as given and as it is, and the canonical git roots (a worktree's main
  /// checkout too). With `writable` (a locked start), only a root OUTSIDE every folder a session can write counts: a session that writes a `.git`
  /// pointer into its own folder could otherwise claim another session's folder as its root and take its servers and approvals.
  public static func projectKeys(_ folder: String, writable: [String]? = nil) -> (keys: [String], problem: String?) {
    let g = gitRoots(folder)
    if let p = g.problem { return ([], p) }
    var keys: [String] = []
    let roots = writable.map { w in g.roots.filter { r in !OsSandboxFolder.inWritable(r, w) } } ?? g.roots
    for k in [folder, realFolder(folder) ?? folder] + roots where !keys.contains(k) { keys.append(k) }
    return (keys, nil)
  }

  // MARK: the files

  private static func kindOf(_ p: String) -> mode_t? {
    var st = stat()
    return lstat(p, &st) == 0 ? st.st_mode & S_IFMT : nil
  }

  /// A private file (mode `mode`) written whole and atomically: no link on the way (the folders from `top` down, and the file), the folder made 0700
  /// when it is ours to make, the temp file created exclusively. Throws a plain line naming our own path only.
  public static func writeLockedFile(_ file: String, _ data: Data, top: String, mode: mode_t = 0o600) throws {
    var chain: [String] = []
    var d = file
    while d.hasPrefix(top + "/") || d == top {
      chain.append(d)
      if d == top { break }
      d = (d as NSString).deletingLastPathComponent
    }
    for p in chain where kindOf(p) == S_IFLNK { throw Failure(message: "a link is in the way at \(p); remove it, then start again") }
    if let k = kindOf(file), k != S_IFREG { throw Failure(message: "\(file) is not a regular file; remove it, then start again") }
    let dir = (file as NSString).deletingLastPathComponent
    do {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    } catch { throw Failure(message: "cannot make \(dir)") }
    if kindOf(dir) != S_IFDIR { throw Failure(message: "\(dir) is not a folder; remove it, then start again") }
    do { try AtomicFile.write(data, to: file, mode: mode) } catch { throw Failure(message: "cannot write \(file)") }
  }

  /// A private folder (0700) made whole: no link on the way (the folders from `top` down, and the folder itself), and nothing but a folder in its place. Throws
  /// a plain line naming our own path only.
  public static func makeLockedFolder(_ dir: String, top: String) throws {
    var d = dir
    while d.hasPrefix(top + "/") || d == top {
      if kindOf(d) == S_IFLNK { throw Failure(message: "a link is in the way at \(d); remove it, then start again") }
      if d == top { break }
      d = (d as NSString).deletingLastPathComponent
    }
    if let k = kindOf(dir), k != S_IFDIR { throw Failure(message: "\(dir) is not a folder; remove it, then start again") }
    do {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      guard chmod(dir, 0o700) == 0 else { throw Failure(message: "") }
    } catch { throw Failure(message: "cannot make \(dir)") }
  }

  /// The folders the owner configured threads to work in (`threads[].session_opts.cwd` of config.json): each one is where another session can write. No
  /// config.json is no folders; one that cannot be read or parsed is a problem (never read as "no folders": that would let a server sit in a folder
  /// another session works in).
  public enum Folders {
    case folders([String])
    case problem(String)
  }

  static let configUnreadable =
    "config.json cannot be read, so Talos cannot tell which folders other sessions can write and the extra lock cannot start Main; fix config.json, then start again"
  static let threadsUnknown =
    "config.json cannot be read, so Talos cannot tell which sessions are running and the extra lock cannot start this thread; fix config.json, then start again"

  /// config.json's parsed value: `.some(nil)` when the file is not there, a `problem` when it is there and cannot be read or parsed (a JSON `null` or a
  /// scalar parses, and holds no threads).
  private static func readConfig(_ talosHome: String) -> (value: Any?, readable: Bool, absent: Bool) {
    let fd = open(talosHome + "/config.json", O_RDONLY | O_CLOEXEC)
    guard fd >= 0 else { return (nil, false, errno == ENOENT) }
    let h = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    guard let data = try? h.readToEnd() else { return (nil, false, false) }
    guard let v = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return (nil, false, false) }
    return (v, true, false)
  }

  public static func configuredFolders(talosHome: String) -> Folders {
    let c = readConfig(talosHome)
    if c.absent { return .folders([]) }
    guard c.readable else { return .problem(configUnreadable) }
    var out: [String] = []
    for t in ((c.value as? [String: Any])?["threads"] as? [Any]) ?? [] {
      if let cwd = ((t as? [String: Any])?["session_opts"] as? [String: Any])?["cwd"] as? String, cwd.hasPrefix("/") { out.append(cwd) }
    }
    return .folders(out)
  }

  public struct ContextInput {
    public var talosHome: String
    public var userHome: String
    /// The session's folder.
    public var folder: String
    /// The login environment: `${VAR}`, PATH and the caches come from it.
    public var env: [String: String]
    /// The folders besides the session's that a session can write (nil: the shared temp folders).
    public var writableRoots: [String]?
    /// The other folders a session can write besides the session's own: the agent folder and every configured thread and lead folder (nil: Main reads
    /// them from config.json; a thread's are what its caller gives).
    public var folders: [String]?
    public init(talosHome: String, userHome: String, folder: String, env: [String: String], writableRoots: [String]? = nil, folders: [String]? = nil) {
      self.talosHome = talosHome
      self.userHome = userHome
      self.folder = folder
      self.env = env
      self.writableRoots = writableRoots
      self.folders = folders
    }
  }

  public enum ContextResult {
    case ready(OsSandboxMcpHarden.Context)
    case refused(String)
  }

  /// What the checks need, with the launcher made (not when `dry`: a dry plan writes nothing and answers as the real one would). The folders a session
  /// can write are its own, the agent's, every configured thread's and the temp folders. A line is a refusal.
  public static func hardenContext(_ i: ContextInput, dry: Bool) -> ContextResult {
    let home: String
    let folder: String
    do {
      home = try P.real(i.talosHome)
      folder = try P.real(i.folder)
    } catch let f as P.Failure {
      return .refused("the extra lock cannot set up its MCP file: \(f.message)")
    } catch { return .refused("the extra lock cannot set up its MCP file: \(error)") }
    var writable: [String] = []
    for p in [folder] + (i.folders ?? []).map({ OsSandboxFolder.realOf($0) }) + (i.writableRoots ?? OsSandboxFolder.tempRoots()) where !writable.contains(p) { writable.append(p) }
    let launcher = launcherPath(talosHome: home)
    if !dry {
      let want = Data(OsSandboxMcpHarden.launcherText.utf8)
      var st = stat()
      let had = kindOf(launcher) == S_IFREG ? FileManager.default.contents(atPath: launcher) : nil
      if had != want || (stat(launcher, &st) == 0 && (st.st_mode & 0o777) != 0o700) {
        do { try writeLockedFile(launcher, want, top: home, mode: 0o700) } catch { return .refused("\(error)") }
      }
    }
    let tmp = tmpPath(talosHome: home)
    if !dry {
      do { try makeLockedFolder(tmp, top: home) } catch { return .refused("\(error)") }
    }
    return .ready(
      OsSandboxMcpHarden.Context(
        writable: writable, env: i.env, userHome: i.userHome, launcher: launcher, mcpCwd: OsSandboxMcpHarden.mcpCwd,
        caches: OsSandboxMcpHarden.ownerCacheEnv(base: i.env, userHome: i.userHome, writable: writable, tmp: tmp)))
  }

  // MARK: the file's text

  /// The text of a locked MCP file: keys sorted (UTF-16 order) at every level, 2-space indent, a trailing newline. The one canonical form both apps
  /// write (JSON.stringify(value, null, 2) of the TypeScript side), so the bytes are the same.
  public static func canonicalText(_ value: Any) -> String { pretty(value, 0) + "\n" }

  private static func quoted(_ s: String) -> String {
    var out = "\""
    for u in s.unicodeScalars {
      switch u {
      case "\"": out += "\\\""
      case "\\": out += "\\\\"
      case "\u{08}": out += "\\b"
      case "\u{0C}": out += "\\f"
      case "\n": out += "\\n"
      case "\r": out += "\\r"
      case "\t": out += "\\t"
      default:
        if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
      }
    }
    return out + "\""
  }

  private static func number(_ n: NSNumber) -> String {
    if CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue ? "true" : "false" }
    if !CFNumberIsFloatType(n) { return n.stringValue }
    let d = n.doubleValue
    if !d.isFinite { return "null" }
    if d == d.rounded(), abs(d) < 1e21 { return String(format: "%.0f", d) }
    // JavaScript writes the exponent without leading zeros ("1e-7", "1e+21")
    let s = "\(d)"
    return s.replacingOccurrences(of: #"e([+-])0+(\d)"#, with: "e$1$2", options: .regularExpression)
  }

  private static func pretty(_ v: Any, _ depth: Int) -> String {
    let pad = String(repeating: "  ", count: depth + 1)
    let end = String(repeating: "  ", count: depth)
    switch v {
    case let d as [String: Any]:
      if d.isEmpty { return "{}" }
      let keys = d.keys.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
      return "{\n" + keys.map { pad + quoted($0) + ": " + pretty(d[$0] as Any, depth + 1) }.joined(separator: ",\n") + "\n" + end + "}"
    case let a as [Any]:
      if a.isEmpty { return "[]" }
      return "[\n" + a.map { pad + pretty($0, depth + 1) }.joined(separator: ",\n") + "\n" + end + "]"
    case let s as String: return quoted(s)
    case let n as NSNumber: return number(n)
    default: return "null"
    }
  }

  // MARK: Main

  /// The words for servers the lock left out: the one plain line the owner gets, each server by name with the reason it was left out. A reason is one of
  /// Talos's own fixed sentences (at most a flag or a variable name in it, never a path, a command or a value).
  public static func leftOutLine(_ left: [LeftOut]) -> String {
    "The extra lock left out \(left.count == 1 ? "this MCP server" : "these MCP servers"): \(left.map { "\($0.name) (\($0.why))" }.joined(separator: "; "))"
  }

  /// The owner line for an --mcp-config file in a folder a session can write: it is not read, whatever it holds.
  static func mcpFileLeftOut(_ written: String) -> String {
    "the MCP file \(written) that Main starts with is in a folder a session can write, so its servers are left out; move it outside the session folders, then start again"
  }

  /// The files (not inline JSON) Main's own arguments name with `--mcp-config`, from `cwd` and by real path: what a session must not edit.
  public static func mcpConfigFiles(_ args: [String], cwd: String) -> [String] {
    let own = args.firstIndex(of: "--") ?? args.count
    var out: [String] = []
    func add(_ v: String) {
      if v.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{") || v.isEmpty { return }
      let path = v.hasPrefix("/") ? v : P.resolve(cwd, v)
      for p in [path, OsSandboxFolder.realOf(path)] where !out.contains(p) { out.append(p) }
    }
    var k = 0
    while k < own {
      let a = args[k]
      if a.hasPrefix("--mcp-config=") {
        add(String(a.dropFirst("--mcp-config=".count)))
      } else if a == "--mcp-config" {
        while k + 1 < own, !args[k + 1].hasPrefix("-") {
          k += 1
          add(args[k])
        }
      }
      k += 1
    }
    return out
  }

  /// The servers an owner's own `--mcp-config` (before `--`) names, and the arguments without those flags and `--strict-mcp-config`. `writable` (the
  /// folders a session can write): a file whose real path (after links) is under one is not read, and says so, because a session could have written what
  /// it holds. A file is read by the real path that was judged, never by the name as written; a name that leads to no file yet is not read at all.
  public static func foldFlags(_ args: [String], cwd: String, read: (String) -> String?, writable: [String] = []) -> (args: [String], extra: [String: [String: Any]], warnings: [String]) {
    var out: [String] = []
    var extra: [String: [String: Any]] = [:]
    var warnings: [String] = []
    let own = args.firstIndex(of: "--") ?? args.count
    func take(_ v: String) {
      let inline = v.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{")
      let path = v.hasPrefix("/") ? v : P.resolve(cwd, v)
      var real: String?
      if !inline {
        real = try? P.real(path)
        if OsSandboxFolder.inWritable(real ?? path, writable) {
          warnings.append(mcpFileLeftOut(v))
          return
        }
      }
      let text: String? = inline ? v : real.flatMap { read($0) }
      guard let text, let parsed = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] else {
        warnings.append("an --mcp-config in the launch arguments could not be read, so its servers are left out")
        return
      }
      let table = (parsed["mcpServers"] as? [String: Any]) ?? parsed
      for (n, d) in table { if let def = d as? [String: Any], def["type"] as? String != "sdk" { extra[n] = def } }
    }
    var folded = false
    var k = 0
    while k < args.count {
      let a = args[k]
      defer { k += 1 }
      if k >= own { out.append(a); continue }
      if a == "--strict-mcp-config" { folded = true; continue }
      if a.hasPrefix("--mcp-config=") {
        take(String(a.dropFirst("--mcp-config=".count)))
        folded = true
        continue
      }
      if a == "--mcp-config" {
        folded = true
        while k + 1 < own, !args[k + 1].hasPrefix("-") {
          k += 1
          take(args[k])
        }
        continue
      }
      out.append(a)
    }
    if folded { warnings.append("the launch arguments' --mcp-config and --strict-mcp-config were folded into Talos's own MCP file") }
    return (out, extra, warnings)
  }

  /// The folders a session can write, as the plan judges them (Main's own, every configured thread's, the temp folders). Empty when they cannot be known: the
  /// plan then refuses the start.
  public static func mcpWritableRoots(_ i: ContextInput) -> [String] {
    var context = i
    if context.folders == nil {
      switch configuredFolders(talosHome: i.talosHome) {
      case .problem: context.folders = []
      case .folders(let f): context.folders = f
      }
    }
    switch hardenContext(context, dry: true) {
    case .refused: return []
    case .ready(let ctx): return ctx.writable
    }
  }

  public struct LeftOut: Equatable, Sendable {
    public var name: String
    public var why: String
  }

  public struct SessionPlan: Equatable, Sendable {
    public var configPath: String
    public var configJSON: Data
    public var allowed: [String]
    /// Servers left out of the file, by name, with what kind of thing was wrong.
    public var leftOut: [LeftOut]
  }

  public enum Planned {
    case refused(String)
    case plan(SessionPlan)
  }

  public struct MainInput {
    public var context: ContextInput
    public var claudeDir: String
    public var trusted: OsSandbox.TrustedBridge?
    /// The system's managed-settings folder the app passes; nil (a manager built without it, a test) reads none.
    public var managedDir: String?
    public var extra: [String: [String: Any]]
    public init(
      context: ContextInput, claudeDir: String, trusted: OsSandbox.TrustedBridge?, managedDir: String?,
      extra: [String: [String: Any]] = [:]
    ) {
      self.context = context
      self.claudeDir = claudeDir
      self.trusted = trusted
      self.managedDir = managedDir
      self.extra = extra
    }
  }

  /// Main's locked MCP file for the agent folder: every server the owner has there, checked. A line is a refusal.
  public static func planMain(_ i: MainInput, dry: Bool) -> Planned {
    let c: OsSandboxMcpHarden.Context
    // every folder another session can write: the configured threads' (the agent folder is the session's own here)
    var context = i.context
    if context.folders == nil {
      switch configuredFolders(talosHome: i.context.talosHome) {
      case .problem(let why): return .refused(why)
      case .folders(let f): context.folders = f
      }
    }
    switch hardenContext(context, dry: dry) {
    case .refused(let why): return .refused(why)
    case .ready(let ctx): c = ctx
    }
    let folder = i.context.folder
    // Claude Code reads `.claude.json` from CLAUDE_CONFIG_DIR when the login environment sets it, else from the home folder
    let configHome = (i.context.env["CLAUDE_CONFIG_DIR"] ?? "").isEmpty ? i.context.userHome : i.claudeDir
    let catalog: WorkerMcp.OwnerCatalog
    switch WorkerMcp.ownerCatalog(
      cwd: folder, home: configHome, claudeDir: i.claudeDir, loadsProject: true, managedDir: i.managedDir ?? Self.noManaged, extra: i.extra,
      writable: c.writable)
    {
    case .problem(let p): return .refused(p)
    case .catalog(let cat): catalog = cat
    }
    let lock = WorkerMcp.Lock(
      ctx: c, catalog: catalog, configPath: mainPath(talosHome: i.context.talosHome), optionalTalos: true,
      talosEntryProblem: talosCheck(agentDir: folder, folder: folder, talosHome: i.context.talosHome, trusted: i.trusted))
    guard let plan = WorkerMcp.plan(
      allow: nil, lock: lock, agentDir: folder, cwd: folder, home: configHome, claudeDir: i.claudeDir, talosHome: i.context.talosHome, threadId: "main",
      configDirSet: WorkerMcp.configDirSet(env: i.context.env), nyx: .init(trusted: i.trusted))
    else { return .refused("the extra lock cannot plan its MCP file") }
    if let fatal = plan.fatal { return .refused(fatal) }
    return .plan(SessionPlan(configPath: plan.configPath, configJSON: plan.configJSON, allowed: plan.allowed, leftOut: plan.leftOut))
  }

  /// A folder that holds no managed settings: where nil points.
  static let noManaged = "/nonexistent-managed-settings"

  // MARK: a thread

  public struct ThreadInput {
    public var context: ContextInput
    public var agentDir: String
    public var claudeDir: String
    public var threadId: String
    /// The thread's MCP list; nil: it has none (every server the owner has for the folder goes in).
    public var allow: [String]?
    /// The session loads the folder's project settings (a thread in the agent folder); false: a thread outside it.
    public var loadsProject: Bool
    public var trusted: OsSandbox.TrustedBridge?
    /// The system's managed-settings folder the app passes; nil (a manager built without it, a test) reads none.
    public var managedDir: String?
    public init(
      context: ContextInput, agentDir: String, claudeDir: String, threadId: String, allow: [String]?, loadsProject: Bool,
      trusted: OsSandbox.TrustedBridge?, managedDir: String?
    ) {
      self.context = context
      self.agentDir = agentDir
      self.claudeDir = claudeDir
      self.threadId = threadId
      self.allow = allow
      self.loadsProject = loadsProject
      self.trusted = trusted
      self.managedDir = managedDir
    }
  }

  public enum ThreadPlanned {
    case refused(String)
    case plan(WorkerMcp.Plan)
  }

  /// A thread session's MCP plan with the lock on: Talos's own locked file, whether or not the thread has an MCP list. With a list, only its servers
  /// go in; with none, every server the owner has for the thread's folder (and no deny rule with it). A line is a refusal.
  public static func planThread(_ i: ThreadInput, dry: Bool) -> ThreadPlanned {
    let c: OsSandboxMcpHarden.Context
    // the folders another session can write: the agent folder and the caller's (every configured thread and lead folder)
    var context = i.context
    context.folders = [i.agentDir] + (i.context.folders ?? [])
    switch hardenContext(context, dry: dry) {
    case .refused(let why): return .refused(why)
    case .ready(let ctx): c = ctx
    }
    if let clash = liveClash(talosHome: i.context.talosHome, threadId: i.threadId, writable: c.writable, userHome: i.context.userHome) { return .refused(clash) }
    let folder = i.context.folder
    let configHome = (i.context.env["CLAUDE_CONFIG_DIR"] ?? "").isEmpty ? i.context.userHome : i.claudeDir
    let catalog: WorkerMcp.OwnerCatalog
    switch WorkerMcp.ownerCatalog(
      cwd: folder, home: configHome, claudeDir: i.claudeDir, loadsProject: i.loadsProject, managedDir: i.managedDir ?? Self.noManaged, writable: c.writable)
    {
    case .problem(let p): return .refused(p)
    case .catalog(let cat): catalog = cat
    }
    let lock = WorkerMcp.Lock(
      ctx: c, catalog: catalog, configPath: workerPath(talosHome: i.context.talosHome, threadId: i.threadId),
      talosEntryProblem: talosCheck(agentDir: i.agentDir, folder: folder, talosHome: i.context.talosHome, trusted: i.trusted))
    guard let plan = WorkerMcp.plan(
      allow: i.allow, lock: lock, agentDir: i.agentDir, cwd: folder, home: configHome, claudeDir: i.claudeDir, talosHome: i.context.talosHome,
      threadId: i.threadId, nyx: .init(trusted: i.trusted))
    else { return .refused("the MCP list needs a talos-app server in the agent folder's .mcp.json") }
    if let fatal = plan.fatal { return .refused(fatal) }
    return .plan(plan)
  }

  // MARK: other live sessions

  /// What another live session is planned to run: its locked file, read from the Talos home (Main's, and each configured thread's). A problem line when
  /// config.json cannot be read (Talos cannot tell which sessions there are).
  private static func liveSessions(talosHome: String, except: String) -> (sessions: [(who: String, file: String)], problem: String?) {
    var out = [(who: "Main", file: mainPath(talosHome: talosHome))]
    let c = readConfig(talosHome)
    if c.absent { return (out, nil) }
    guard c.readable, !(c.value is NSNull) else { return ([], threadsUnknown) }
    for t in ((c.value as? [String: Any])?["threads"] as? [Any]) ?? [] {
      guard let id = (t as? [String: Any])?["id"] as? String, id != except, id.utf8.count <= 64, !id.isEmpty,
        id.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) || $0 == 0x5F || $0 == 0x2D })
      else { continue }
      out.append((who: "thread \(id)", file: workerPath(talosHome: talosHome, threadId: id)))
    }
    return (out, nil)
  }

  /// The paths a planned server runs, resolved as the path rule resolves them (`OsSandboxMcpHarden.wordPath`): its program and the value of each argument that
  /// names a path, a relative one read from "/" (where the launcher starts the program); or the words of its headersHelper. `tops`: the top folder of a python
  /// `-m` module, which is read from "/" too (`-m opt.tools.server` runs code under /opt). Nil: its headersHelper is a line Talos did not write (`ShellLine.split`).
  private static func plannedPaths(_ def: [String: Any], userHome: String) -> (paths: [String], tops: [String])? {
    var words: [String] = []
    if def["command"] is String {
      words = ((def["args"] as? [Any]) ?? []).dropFirst(2).compactMap { $0 as? String }
    } else if let line = def["headersHelper"] as? String {
      guard let read = ShellLine.split(line) else { return nil }  // a line Talos did not write: it cannot be judged, so the caller refuses
      words = read
    }
    var paths: [String] = []
    for w in words {
      if let p = OsSandboxMcpHarden.wordPath(w, userHome: userHome), p.utf8.contains(0x2F) { paths.append(p.hasPrefix("/") ? p : "/" + p) }
    }
    var tops: [String] = []
    if let first = words.first, OsSandboxMcpHarden.isPythonName((first as NSString).lastPathComponent),
      let module = OsSandboxMcpHarden.pythonModule(Array(words.dropFirst())) {
      tops.append("/" + (module.components(separatedBy: ".").first ?? ""))
    }
    return (paths, tops)
  }

  /// A thread folder added after other sessions started: a server another live session is planned to run (Main's file, and the files of the configured
  /// threads) that sits inside a folder this thread can write would be code this thread could change. A plain line naming the server and the session,
  /// never a command; nil when none does.
  static func liveClash(talosHome: String, threadId: String, writable: [String], userHome: String) -> String? {
    let live = liveSessions(talosHome: talosHome, except: threadId)
    if let problem = live.problem { return problem }
    func inside(_ p: String, _ w: String) -> Bool { w == "/" || OsSandboxFolder.under(p, w) }
    for (who, file) in live.sessions {
      // a file that vanished between the listing and now (its session ended) is not running anything; one that is there but cannot be read or parsed
      // cannot be judged, so the thread is refused
      let unreadable = "the locked MCP file that \(who) runs cannot be read, so Talos cannot tell what it runs and the extra lock cannot start this thread; fix or remove that file, then start again"
      let data: Data
      do { data = try Data(contentsOf: URL(fileURLWithPath: file)) } catch let e as NSError where e.domain == NSCocoaErrorDomain && e.code == NSFileReadNoSuchFileError { continue } catch { return unreadable }
      guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return unreadable }
      if let listed = root["mcpServers"], !(listed is [String: Any]) { return unreadable }
      let servers = (root["mcpServers"] as? [String: Any]) ?? [:]
      for name in servers.keys.sorted(by: { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }) {
        guard name != "talos-app", let def = servers[name] as? [String: Any] else { continue }
        // the path and its parent folder, by real path (a link into the folder counts, though the file is not there yet); a module's top folder clashes
        // when it holds a folder this thread can write
        guard let planned = plannedPaths(def, userHome: userHome) else {
          return "the MCP server \(name) that \(who) runs has a command line Talos cannot read, so Talos cannot tell whether it is inside a folder this thread can write; fix or remove that server, then start again"
        }
        let pathHit = planned.paths.contains { p in
          OsSandboxFolder.inWritable(p, writable) || OsSandboxFolder.inWritable((p as NSString).deletingLastPathComponent, writable)
        }
        let topHit = planned.tops.contains { t in writable.contains { inside(OsSandboxFolder.realOf($0), t) } }
        if pathHit || topHit {
          return "the MCP server \(name) that \(who) runs is inside a folder this thread can write; move the thread's folder or that server, then start again"
        }
      }
    }
    return nil
  }

  /// With the lock on, Main's file tools may not edit the files the lock reads the owner's servers from: Claude Code's global config (`.claude.json`, or the
  /// older `.config.json`) and the user settings. A server added there would be read at the next start (and checked, but the owner did not add it).
  public static func lockedMainDenyRules(userHome: String, claudeDir: String, configHome: String, mcpFiles: [String] = []) -> [String] {
    var files: [String] = []
    for f in mcpFiles + [configHome + "/.claude.json", userHome + "/.claude.json", claudeDir + "/.config.json", userHome + "/.claude/.config.json", claudeDir + "/settings.json", userHome + "/.claude/settings.json"]
    where !files.contains(f) { files.append(f) }
    return WorkerFence.settingsDeny(projectFolders: [], configDirs: [], files: files)
  }

  /// The `talos-app` check for the agent folder's own entry, as the sandbox's folder check makes it: one plain line, or nil.
  public static func talosCheck(agentDir: String, folder: String, talosHome: String, trusted: OsSandbox.TrustedBridge?) -> ([String: Any]) -> String? {
    { entry in
      OsSandboxFolder.talosEntryLine(file: agentDir + "/.mcp.json", entry: entry, folder: folder, talosHome: talosHome, trusted: trusted?.asTrusted)
    }
  }

  /// The last check before a session starts: the locked file is still one regular file with one name and exactly the bytes that were planned, and so
  /// is the launcher. A plain line refuses the start.
  public static func recheck(file: String, bytes: Data, talosHome: String) -> String? {
    for (p, want) in [(file, bytes), (launcherPath(talosHome: talosHome), Data(OsSandboxMcpHarden.launcherText.utf8))] {
      var st = stat()
      guard lstat(p, &st) == 0 else { return "\(p) cannot be read; start again" }
      if (st.st_mode & S_IFMT) != S_IFREG { return "\(p) is not a regular file; remove it, then start again" }
      if st.st_nlink != 1 { return "\(p) has another name on this disk (a hard link); remove the other link, then start again" }
      guard FileManager.default.contents(atPath: p) == want else { return "\(p) changed after it was written; start again" }
    }
    return nil
  }
}
