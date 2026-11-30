import Foundation

/// What the owner defined for a folder, read the way Claude Code reads it, for the locked MCP file (OsSandboxMcp.swift; the twin of
/// `ownerMcpCatalog`, `deniedMcpNames` and the plugin readers of apps/bridge/src/supervisor/worker-mcp.ts and plugin-hooks.ts). With the lock on a
/// session starts with `--strict-mcp-config`, so Claude Code reads none of these places itself: Talos reads them and writes the result, checked,
/// into one file the session cannot read or write.
extension WorkerMcp {
  private typealias P = OsSandboxPaths

  public struct OwnerCatalog {
    /// Every server the owner defined for the folder (user, local, approved-or-not project, plugin, and the extra ones), less what he switched off or
    /// denied. Holds credentials: never log it.
    var entries: [String: Entry]
    /// Whether the owner approved this project-scope server: `enabledMcpjsonServers` or `enableAllProjectMcpServers`; `disabledMcpjsonServers` beats both.
    let enabled: Set<String>
    let disabled: Set<String>
    let all: Bool
    /// Project servers left out because their `.mcp.json` sits where a session can write: name to why.
    var skipped: [String: String] = [:]
    public func approved(_ name: String) -> Bool { !disabled.contains(name) && (all || enabled.contains(name)) }
    public var names: [String] { Array(entries.keys) }
  }

  public enum CatalogResult {
    case catalog(OwnerCatalog)
    case problem(String)
  }

  private static func strings(_ v: Any?) -> [String] { (v as? [Any])?.compactMap { $0 as? String } ?? [] }

  /// What the managed settings and the owner's settings.json deny (`deniedMcpServers`): by name, by command line, by address (`*` matches any run of characters).
  struct Denied {
    var names = Set<String>()
    var commands: [[String]] = []
    var urls: [NSRegularExpression] = []
  }

  static func denied(claudeDir: String, managedDir: String) -> Denied {
    var files = [claudeDir + "/settings.json", managedDir + "/managed-settings.json"]
    for n in ((try? FileManager.default.contentsOfDirectory(atPath: managedDir + "/managed-settings.d")) ?? []).sorted()
    where n.hasSuffix(".json") && !n.hasPrefix(".") { files.append(managedDir + "/managed-settings.d/" + n) }
    var out = Denied()
    for f in files {
      for e in (object(at: f)?["deniedMcpServers"] as? [Any]) ?? [] {
        guard let d = e as? [String: Any] else { continue }
        if let n = d["serverName"] as? String { out.names.insert(n) }
        if let c = d["serverCommand"] as? [Any], c.allSatisfy({ $0 is String }) { out.commands.append(c.compactMap { $0 as? String }) }
        if let u = d["serverUrl"] as? String {
          let pattern = "^" + u.components(separatedBy: "*").map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: ".*") + "\\z"
          if let re = try? NSRegularExpression(pattern: pattern) { out.urls.append(re) }
        }
      }
    }
    return out
  }

  /// The server names the managed settings and the owner's settings.json deny by name, whatever else says they are on.
  public static func deniedNames(claudeDir: String, managedDir: String) -> Set<String> { denied(claudeDir: claudeDir, managedDir: managedDir).names }

  /// Is this definition (as the owner wrote it, before any rewriting) one a deny entry names by its command line or address?
  private static func deniedByShape(_ def: [String: Any], _ d: Denied) -> Bool {
    if let command = def["command"] as? String {
      let line = [command] + strings(def["args"])
      return d.commands.contains { $0 == line }
    }
    if let url = def["url"] as? String {
      return d.urls.contains { $0.firstMatch(in: url, range: NSRange(url.startIndex..., in: url)) != nil }
    }
    return false
  }

  /// What Claude Code would run in `cwd`, read the way it reads it: the user's and the folder's local servers (by every key of the folder), the
  /// `.mcp.json` of the folder and of EVERY parent (the nearest wins), and the enabled plugins' servers; `extra` (servers named by an owner's
  /// `--mcp-config`) last. Approvals come from the owner's own files only: the global config's entry for the folder, his settings.json and, when the
  /// session loads project settings, the folder's and its roots' settings.local.json (which a session cannot write). The repository's own
  /// settings.json is never read, so a cloned repository cannot approve its own servers.
  /// `writable` (a locked start): a `.mcp.json` in a folder a session can write (another session's folder, a temp folder) is not read, its servers are
  /// named in `skipped`; only the session's own top-level file, which the sandbox keeps unwritable, is.
  public static func ownerCatalog(
    cwd: String, home: String, claudeDir: String, loadsProject: Bool, managedDir: String, extra: [String: [String: Any]] = [:],
    writable: [String]? = nil
  ) -> CatalogResult {
    let k = OsSandboxMcp.projectKeys(cwd, writable: writable)
    if let p = k.problem { return .problem(p) }
    var out: [String: Entry] = [:]
    var skipped: [String: String] = [:]
    let top = real(cwd)
    // project scope: every .mcp.json from the folder up; a nearer one is not replaced by a farther one
    var d = top
    while true {
      if let f = object(at: d + "/.mcp.json") {
        // the session's own top-level file is the one exception, and only while no other session's folder holds it
        let unsafe = writable?.contains { OsSandboxFolder.inWritable(d, [$0]) && !(d == top && $0 == top) } ?? false
        for (n, v) in table(f["mcpServers"] ?? f) {
          if unsafe { skipped[n] = "its .mcp.json is in a folder a session can write" } else if out[n] == nil { out[n] = Entry(def: v, scope: "project") }
        }
      }
      let up = (d as NSString).deletingLastPathComponent
      if up == d || up.isEmpty { break }
      d = up
    }
    var local: [String: [String: Any]] = [:]
    var off = Set<String>(), enabled = Set<String>(), disabled = Set<String>()
    var all = false
    func take(_ s: [String: Any]?) {
      guard let s else { return }
      enabled.formUnion(strings(s["enabledMcpjsonServers"]))
      disabled.formUnion(strings(s["disabledMcpjsonServers"]))
      if s["enableAllProjectMcpServers"] as? Bool == true { all = true }
    }
    for file in globalConfigFiles(home: home, claudeDir: claudeDir, configDirSet: false) {
      guard let j = object(at: file) else { continue }
      for (n, v) in table(j["mcpServers"]) { out[n] = Entry(def: v, scope: "user") }
      let projects = j["projects"] as? [String: Any]
      for key in k.keys {
        let p = projects?[key] as? [String: Any]
        for (n, v) in table(p?["mcpServers"]) { local[n] = v }
        off.formUnion(strings(p?["disabledMcpServers"]))
        take(p)
      }
    }
    for (n, v) in local { out[n] = Entry(def: v, scope: "local") }
    for (n, v) in pluginServers(claudeDir: claudeDir, projectDir: cwd) { out[n] = v }
    for (n, v) in extra { out[n] = Entry(def: v, scope: "user") }
    take(object(at: claudeDir + "/settings.json"))
    if loadsProject { for root in k.keys { take(object(at: root + "/.claude/settings.local.json")) } }
    let denied = denied(claudeDir: claudeDir, managedDir: managedDir)
    for n in off.union(denied.names) { out[n] = nil }
    // a deny that names a command line or an address is matched against the definition as the owner wrote it, before it is rewritten
    for (n, e) in out where deniedByShape(e.def, denied) { out[n] = nil }
    out[appName] = nil
    skipped[appName] = nil // talos-app is read from the agent folder on its own, and checked whole
    for n in out.keys { skipped[n] = nil }
    return .catalog(OwnerCatalog(entries: out, enabled: enabled, disabled: disabled, all: all, skipped: skipped))
  }

  // MARK: plugins

  /// A JSON file inside a plugin's folder: its object, `.absent` when it is not there, `.unreadable` when it is there and cannot be read as one (over
  /// the size cap, a link out of the folder, not JSON). A link inside the folder is followed; one that leaves it is not.
  enum Read {
    case absent
    case unreadable
    case object([String: Any])
  }

  private static let readMax = 1_000_000

  private static func inside(_ root: String, _ path: String) -> String? {
    guard let r = try? P.real(path), let base = try? P.real(root) else { return nil }
    return r != base && r.hasPrefix(base + "/") ? r : nil
  }

  static func readObject(_ root: String, _ path: String) -> Read {
    var st = stat()
    guard lstat(path, &st) == 0 else { return errno == ENOENT ? .absent : .unreadable }
    guard let real = inside(root, path) else { return .unreadable }
    let fd = open(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return .unreadable }
    let h = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var fs = stat()
    guard fstat(fd, &fs) == 0, (fs.st_mode & S_IFMT) == S_IFREG, fs.st_size <= readMax,
      let data = try? h.readToEnd(), let v = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return .unreadable }
    return .object(v)
  }

  /// The servers of a parsed file or inline table: wrapped `{mcpServers:{…}}`, or the bare table (name to definition).
  private static func addServers(_ into: inout [String: [String: Any]], _ v: [String: Any]) {
    for (k, d) in table(v["mcpServers"] ?? v) { into[k] = d }
  }

  /// Servers named by an `mcpServers` value: an object (the table), a path, or an array of paths and tables. True when a path cannot be read.
  private static func serversFrom(_ root: String, _ v: Any?, _ into: inout [String: [String: Any]]) -> Bool {
    var unreadable = false
    for item in (v as? [Any]) ?? [v as Any] {
      if let o = item as? [String: Any] {
        addServers(&into, o)
      } else if let rel = item as? String {
        let full = P.resolve(root, rel)
        switch inside(root, full) == nil ? Read.unreadable : readObject(root, full) {
        case .unreadable: unreadable = true
        case .object(let f): addServers(&into, f)
        case .absent: break
        }
      }
    }
    return unreadable
  }

  /// The MCP servers Claude Code starts for a plugin, by name: `.mcp.json`, `mcpServers` in `.claude-plugin/plugin.json` as an object, a path or an
  /// array of both, and `mcpServers` in the marketplace entry only with `strict: false`.
  static func pluginServerDefs(root: String, entry: [String: Any]?) -> [String: [String: Any]] {
    var servers: [String: [String: Any]] = [:]
    if case .object(let mcp) = readObject(root, root + "/.mcp.json") { addServers(&servers, mcp) }
    if case .object(let manifest) = readObject(root, root + "/.claude-plugin/plugin.json"), let m = manifest["mcpServers"] {
      _ = serversFrom(root, m, &servers)
    }
    if let entry, entry["strict"] as? Bool == false, let m = entry["mcpServers"] { _ = serversFrom(root, m, &servers) }
    return servers
  }

  /// The plugin's entry in a marketplace that is on this computer (read only): whether the marketplace is added, whether it is a local folder (Claude
  /// Code then loads its plugins from the SOURCE folder), the plugin's folder inside it when its source is a local `./` path, and its entry.
  static func marketplaceInfo(claudeDir: String, marketplace: String, plugin: String) -> (known: Bool, local: Bool, root: String?, entry: [String: Any]?, loc: String?) {
    guard let all = object(at: claudeDir + "/plugins/known_marketplaces.json"), let k = all[marketplace] as? [String: Any] else { return (false, false, nil, nil, nil) }
    let local = (k["source"] as? [String: Any])?["source"] as? String == "directory"
    let loc = (k["installLocation"] as? String).flatMap { $0.hasPrefix("/") ? $0 : nil } ?? claudeDir + "/plugins/marketplaces/" + marketplace
    guard let m = object(at: loc + "/.claude-plugin/marketplace.json"),
      let entry = ((m["plugins"] as? [Any]) ?? []).compactMap({ $0 as? [String: Any] }).first(where: { $0["name"] as? String == plugin })
    else { return (true, local, nil, nil, nil) }
    var root: String?
    if let src = entry["source"] as? String, src.hasPrefix("./") {
      let r = P.resolve(loc, src)
      root = r == loc ? loc : (r.hasPrefix(loc + "/") ? r : nil)
    }
    return (true, local, root, entry, loc)
  }

  /// The folder Claude Code loads an INSTALLED plugin from, and its marketplace entry: the cache copy (`installRoot`), except for a local-folder
  /// marketplace, where it is the source folder.
  static func pluginSource(claudeDir: String, key: String, name: String, installRoot: String) -> (root: String, entry: [String: Any]?, entryFrom: String?) {
    let market = key.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false).dropFirst().first.map(String.init) ?? ""
    let m = marketplaceInfo(claudeDir: claudeDir, marketplace: market, plugin: name)
    var isDir: ObjCBool = false
    let usable = m.local && m.root.map { FileManager.default.fileExists(atPath: $0, isDirectory: &isDir) } == true
    return (usable ? (m.root ?? installRoot) : installRoot, m.entry, m.entry != nil ? m.loc : nil)
  }

  /// A placeholder left after the fill that this app cannot name: `${CLAUDE_PLUGIN_DATA}`, any newer plugin path, an option. Keys and values both.
  private static func hasPlaceholder(_ v: Any) -> Bool {
    func bad(_ s: String) -> Bool { s.contains("${CLAUDE_PLUGIN_") || s.contains("${user_config.") }
    if let s = v as? String { return bad(s) }
    if let a = v as? [Any] { return a.contains(where: hasPlaceholder) }
    if let d = v as? [String: Any] { return d.contains { bad($0.key) || hasPlaceholder($0.value) } }
    return false
  }

  /// Servers of plugins that are installed and switched on, named `plugin:<plugin>:<server>`, from where Claude Code loads the plugin (its
  /// `.mcp.json`, `mcpServers` in `.claude-plugin/plugin.json`, the marketplace entry's with `strict: false`). `${CLAUDE_PLUGIN_ROOT}` and
  /// `${CLAUDE_PROJECT_DIR}` are filled in and `CLAUDE_PLUGIN_ROOT` is set in a stdio server's environment; any other plugin placeholder is unfillable.
  static func pluginServers(claudeDir: String, projectDir: String) -> [String: Entry] {
    var out: [String: Entry] = [:]
    for plugin in installedPlugins(claudeDir: claudeDir) where plugin.enabled {
      let src = pluginSource(claudeDir: claudeDir, key: plugin.key, name: plugin.name, installRoot: plugin.root)
      for (server, def) in pluginServerDefs(root: src.root, entry: src.entry) {
        var filled = substitute(def, root: src.root, project: projectDir) as? [String: Any] ?? def
        if def["command"] != nil {
          var env = (filled["env"] as? [String: Any]) ?? [:]
          env["CLAUDE_PLUGIN_ROOT"] = src.root
          filled["env"] = env
        }
        // the entry's marketplace folder too: its marketplace.json supplies servers (strict: false) whatever folder the plugin itself loads from
        var roots: [String] = []
        for r in [src.root, plugin.root] + (src.entryFrom.map { [$0] } ?? []) where !roots.contains(r) { roots.append(r) }
        out["plugin:\(plugin.name):\(server)"] = Entry(def: filled, scope: "plugin", unfillable: hasPlaceholder(filled), roots: roots)
      }
    }
    return out
  }
}
