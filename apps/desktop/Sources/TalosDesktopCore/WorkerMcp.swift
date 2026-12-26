import Foundation

/// The MCP allow list at launch (docs/OPTION-C.md "Leads and the fence", `session_opts.mcp_allow`). No list: the session gets what Claude
/// Code gives it, as before. A list, even an empty one: `--strict-mcp-config` with a generated config holding `talos-app` (always) and the
/// definition of each listed server, copied from where the owner defined it; the claude.ai connectors and Chrome off; the browser and screen
/// servers denied; `mcp__<server>__*` denied for the servers that exist but are not on the list.
///
/// A server definition can carry credentials (`env`, `headers`). They are copied byte for byte into one file the app writes (0600, in a 0700
/// folder, atomically, never through a link), and no value from a definition is ever put in a log line, a notice or an error.
public enum WorkerMcp {
  public static let appName = "talos-app"
  /// Servers no list can open: they drive the owner's browser and screen.
  public static let neverOpen = ["claude-in-chrome", "computer-use"]
  /// Denied to every Talos session, list or no list: Claude Code's own screen control. Talos's screen tools replace it
  /// (`screen_*`, through the app's screen helper), so its terminal permission dialog can never park a session.
  public static let alwaysDenied = ["computer-use"]

  /// A claude.ai account connector, as Claude Code names it (`claude.ai Gmail`).
  public static func isConnector(_ name: String) -> Bool { name.lowercased().hasPrefix("claude.ai ") }

  /// The prefix Claude Code gives a server's tools (`mcp__<prefix>__<tool>`), as its own function has it (read from the 2.1.322 binary):
  /// every UTF-16 code unit outside ASCII letters, digits, `_` and `-` becomes `_` (so a character outside the BMP is two), and a name
  /// that starts with `claude.ai ` then has its runs of `_` made one and a leading or trailing `_` dropped. A plugin's server
  /// `plugin:<plugin>:<server>` comes out as `plugin_<plugin>_<server>` by the same rule. By code unit throughout, the check for the
  /// start of the name included: Swift compares Strings by Character, and a combining mark after that space would hide it. The
  /// bridge's `mcpToolPrefix` (packages/protocol/src/worker-mcp.ts) is the same function; the two share their test cases.
  public static func prefix(_ name: String) -> String {
    let under = UInt8(ascii: "_")
    var out = name.utf16.map { u -> UInt8 in
      switch u {
      case 0x30...0x39, 0x41...0x5A, 0x61...0x7A, 0x5F, 0x2D: return UInt8(u)
      default: return under
      }
    }
    if name.utf16.starts(with: "claude.ai ".utf16) {
      var one: [UInt8] = []
      for b in out where !(b == under && one.last == under) { one.append(b) }
      if one.first == under { one.removeFirst() }
      if one.last == under { one.removeLast() }
      out = one
    }
    return String(decoding: out, as: UTF8.self)
  }

  public static func configPath(talosHome: String, threadId: String) -> String {
    "\(talosHome)/workers/\(threadId)/mcp/mcp.json"
  }

  /// Claude Code's config folder: `CLAUDE_CONFIG_DIR` when the login environment sets it (absolute), else `<home>/.claude`.
  public static func claudeDir(home: String, env: [String: String]) -> String {
    if let c = env["CLAUDE_CONFIG_DIR"], c.hasPrefix("/") {
      var d = c
      while d.count > 1, d.hasSuffix("/") { d.removeLast() }
      return d
    }
    return home + "/.claude"
  }

  // MARK: where the owner defined servers

  static func object(at path: String) -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: path) else { return nil }
    return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
  }

  /// A server table with the entries that are not objects, and the ones only an SDK host can register, left out.
  static func table(_ raw: Any?) -> [String: [String: Any]] {
    var out: [String: [String: Any]] = [:]
    for (k, v) in (raw as? [String: Any]) ?? [:] {
      guard let def = v as? [String: Any], def["type"] as? String != "sdk" else { continue }
      out[k] = def
    }
    return out
  }

  /// The keys Claude Code files a folder's local settings under: the folder as given and as it is, and the canonical git roots (a worktree's is the main
  /// checkout's). A `.git` that cannot be followed adds none here; a locked start refuses it (`OsSandboxMcp.projectKeys`).
  static func folderKeys(_ cwd: String) -> [String] {
    var out: [String] = []
    for k in [cwd, real(cwd)] + OsSandboxMcp.gitRoots(cwd).roots where !out.contains(k) { out.append(k) }
    return out
  }

  static func real(_ p: String) -> String {
    guard let r = realpath(p, nil) else { return p }
    defer { free(r) }
    return String(cString: r)
  }

  /// A server and where it was defined: `user`, `local` (the owner's own entry for the folder in the global config), `project` (the
  /// folder's `.mcp.json`) or `plugin`. `unfillable`: a plugin server that names a path this app cannot fill in.
  struct Entry {
    var def: [String: Any]
    var scope: String
    var unfillable = false
    /// A plugin server: the folders it comes from (its install folder, the source folder of a local marketplace, and the marketplace folder its entry is read
    /// from), whatever kind of server it is.
    var roots: [String]?
  }

  /// Every server a session started in `cwd` could use, by name: local over user over project, so a `.mcp.json` the folder ships
  /// (which anyone can write) never shadows a definition the owner made. That is Talos's own order, the same in worker-mcp.ts, for the
  /// file it writes itself; Claude Code (2.1.358, checked) lets the project's one win over the user's. Plugin servers are namespaced
  /// (`plugin:<plugin>:<server>`) and cannot collide. Holds credentials: never log it.
  static func entries(cwd: String, home: String, claudeDir: String, configDirSet: Bool = false) -> [String: Entry] {
    var out: [String: Entry] = [:]
    if let project = object(at: cwd + "/.mcp.json") {
      // both shapes: `{ "mcpServers": { … } }` and the table itself
      for (k, v) in table(project["mcpServers"] ?? project) { out[k] = Entry(def: v, scope: "project") }
    }
    var local: [String: [String: Any]] = [:]
    for file in globalConfigFiles(home: home, claudeDir: claudeDir, configDirSet: configDirSet) {
      guard let j = object(at: file) else { continue }
      for (k, v) in table(j["mcpServers"]) { out[k] = Entry(def: v, scope: "user") }
      let projects = j["projects"] as? [String: Any]
      for key in folderKeys(cwd) {
        if let p = projects?[key] as? [String: Any] { for (k, v) in table(p["mcpServers"]) { local[k] = v } }
      }
    }
    for (k, v) in local { out[k] = Entry(def: v, scope: "local") }
    for (k, v) in pluginServers(claudeDir: claudeDir, projectDir: cwd) { out[k] = v }
    return out
  }

  /// The server names the folder's own `.mcp.json` defines (both shapes), for reading a name Claude Code's question wrapped over rows: the
  /// screen's two halves are only a name when they join into one of these (`DialogReader`). Nothing here approves anything.
  public static func projectNames(cwd: String) -> [String] {
    guard let project = object(at: cwd + "/.mcp.json") else { return [] }
    return table(project["mcpServers"] ?? project).keys.sorted()
  }

  /// Every server a session started in `cwd` could use, by name, with its definition.
  public static func catalog(cwd: String, home: String, claudeDir: String) -> [String: [String: Any]] {
    entries(cwd: cwd, home: home, claudeDir: claudeDir).mapValues { $0.def }
  }

  /// The names a session started in `cwd` can really use (main's, for the ceiling, with `cwd` the agent folder): not the servers the
  /// owner switched off for the folder (`/mcp`'s toggle, `projects[<folder>].disabledMcpServers`), and of the folder's own `.mcp.json`
  /// only what was approved. So a worker's ceiling is never wider than what main has.
  public static func visibleNames(cwd: String, home: String, claudeDir: String, configDirSet: Bool = false) -> Set<String> {
    var off = Set<String>()
    for file in globalConfigFiles(home: home, claudeDir: claudeDir, configDirSet: configDirSet) {
      let projects = object(at: file)?["projects"] as? [String: Any]
      for key in folderKeys(cwd) {
        let list = (projects?[key] as? [String: Any])?["disabledMcpServers"] as? [Any] ?? []
        off.formUnion(list.compactMap { $0 as? String })
      }
    }
    let names = entries(cwd: cwd, home: home, claudeDir: claudeDir, configDirSet: configDirSet).filter { name, e in
      !off.contains(name)
        && (e.scope != "project" || projectApproved(name, cwd: cwd, home: home, claudeDir: claudeDir, configDirSet: configDirSet))
    }.keys
    return Set(names).union([appName])
  }

  /// Whether the environment names a config folder (`CLAUDE_CONFIG_DIR`, absolute): the same rule as `claudeDir`.
  public static func configDirSet(env: [String: String]) -> Bool { env["CLAUDE_CONFIG_DIR"]?.hasPrefix("/") == true }

  /// The global config Claude Code itself reads: `.claude.json` in `CLAUDE_CONFIG_DIR` when that is set, else in the home folder (read
  /// from the 2.1.322 binary: `join(CLAUDE_CONFIG_DIR || homedir(), ".claude.json")`). Nothing else: with no `CLAUDE_CONFIG_DIR`, a stale
  /// `~/.claude/.claude.json` is not Claude Code's, and must not define or approve a server. `configDirSet` tells a `CLAUDE_CONFIG_DIR`
  /// that names `~/.claude` itself from none at all; a config folder other than `~/.claude` can only have come from the variable.
  static func globalConfigFiles(home: String, claudeDir: String, configDirSet: Bool = false) -> [String] {
    func trim(_ p: String) -> String {
      var h = p
      while h.count > 1, h.hasSuffix("/") { h.removeLast() }
      return h
    }
    let h = trim(home)
    let c = trim(claudeDir)
    // the older name Claude Code reads first when it is a non-empty file (`OsSandboxMcp.claudeConfigFile`)
    let legacy = c + "/.config.json"
    var st = stat()
    if stat(legacy, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size > 0 { return [legacy] }
    return [!configDirSet && c == h + "/.claude" ? h + "/.claude.json" : c + "/.claude.json"]
  }

  /// What the owner approved of the folder's `.mcp.json`. The docs name the keys (`enabledMcpjsonServers`, `enableAllProjectMcpServers`,
  /// `disabledMcpjsonServers`) and say they live in settings files; they do not say whether Claude Code also keeps them in the folder's
  /// entry in the global config, which older versions do, so both are read: the folder's entry in the global config, and the user's own
  /// `settings.json`. The folder's own settings files are NOT read: a cloned repository can't approve its own servers, and a thread
  /// session outside the agent folder does not load them anyway (`--setting-sources user`), so an approval kept there is none. A
  /// rejection beats an approval.
  static func projectApproved(_ name: String, cwd: String, home: String, claudeDir: String, configDirSet: Bool = false) -> Bool {
    var enabled = Set<String>()
    var disabled = Set<String>()
    var all = false
    func take(_ o: [String: Any]?) {
      guard let o else { return }
      enabled.formUnion((o["enabledMcpjsonServers"] as? [String]) ?? [])
      disabled.formUnion((o["disabledMcpjsonServers"] as? [String]) ?? [])
      if o["enableAllProjectMcpServers"] as? Bool == true { all = true }
    }
    for file in globalConfigFiles(home: home, claudeDir: claudeDir, configDirSet: configDirSet) {
      let projects = object(at: file)?["projects"] as? [String: Any]
      for key in folderKeys(cwd) { take(projects?[key] as? [String: Any]) }
    }
    take(object(at: claudeDir + "/settings.json"))
    return !disabled.contains(name) && (all || enabled.contains(name))
  }

  /// The installed plugins: `<name>@<marketplace>` key, name, install folder, and whether the owner has it switched on. Both layouts of
  /// `installed_plugins.json` are read (a list of installs per plugin, or one object), neither verified against Claude Code's own code.
  static func installedPlugins(claudeDir: String) -> [(key: String, name: String, root: String, enabled: Bool)] {
    guard let installed = object(at: claudeDir + "/plugins/installed_plugins.json"),
      let plugins = installed["plugins"] as? [String: Any]
    else { return [] }
    let enabled = (object(at: claudeDir + "/settings.json")?["enabledPlugins"] as? [String: Any]) ?? [:]
    var out: [(key: String, name: String, root: String, enabled: Bool)] = []
    for (key, value) in plugins.sorted(by: { $0.key < $1.key }) {
      let entry = (value as? [Any])?.compactMap { $0 as? [String: Any] }.last ?? (value as? [String: Any])
      guard let root = entry?["installPath"] as? String, root.hasPrefix("/") else { continue }
      let name = String(key.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
      guard !name.isEmpty else { continue }
      out.append((key: key, name: name, root: root, enabled: enabled[key] as? Bool == true))
    }
    return out
  }

  static func substitute(_ v: Any, root: String, project: String) -> Any {
    if let s = v as? String {
      return s.replacingOccurrences(of: "${CLAUDE_PLUGIN_ROOT}", with: root).replacingOccurrences(of: "${CLAUDE_PROJECT_DIR}", with: project)
    }
    if let a = v as? [Any] { return a.map { substitute($0, root: root, project: project) } }
    if let d = v as? [String: Any] { return d.mapValues { substitute($0, root: root, project: project) } }
    return v
  }

  /// The plugins that carry a messaging channel into a session: never on a thread session's list.
  static func isChannelPlugin(_ name: String) -> Bool {
    let parts = name.split(separator: ":", omittingEmptySubsequences: false)
    return parts.count >= 3 && parts[0] == "plugin" && ["telegram", "imessage"].contains(String(parts[1]))
  }

  // MARK: the plan

  public struct Plan: Equatable, Sendable {
    public var configPath: String
    /// The bytes of the generated `mcp.json`.
    public var configJSON: Data
    /// The listed servers whose definitions are in the file, in the order listed. `talos-app` is always in it and is not named here.
    public var allowed: [String]
    /// Listed servers that exist nowhere: skipped, and told to the thread.
    public var missing: [String]
    /// Listed servers a thread session can never have (connectors, the browser, channel plugins) or that this app cannot set up (a plugin
    /// path it cannot fill in): left out, and told to the thread.
    public var refused: [String]
    /// `mcp__<server>__*` for the servers that exist but are not on the list, and for the connectors.
    public var denyRules: [String]
    /// Listed servers that are the owner's own for the thread folder, with where he defined them (`local` or `project`).
    public var ownFolder: [String: String]
    /// Set when a listed server of the folder's `.mcp.json` has not been approved there: the plan is not launched, and this says how to fix it.
    public var refusal: String?
    /// Every installed plugin that is not on the list (`<name>@<marketplace>`): switched off in the worker's settings.
    public var disabledPlugins: [String]
    /// With the extra lock on (a `lock` was given): the file is Talos's own locked one, and these were left out of it, each with why (the name and a
    /// kind of thing, never a value).
    public var locked = false
    public var leftOut: [OsSandboxMcp.LeftOut] = []
    /// With the lock on and no list: every server the owner has for the folder is in the file, and no deny rule or plugin switch goes with it.
    public var all = false
    /// The start is refused with this (a `talos-app` entry that is not Talos's own).
    public var fatal: String?
  }

  /// What a locked plan needs from the caller: the hardened check's context, the owner's catalog, and the `talos-app` check.
  public struct Lock {
    public var ctx: OsSandboxMcpHarden.Context
    public var catalog: OwnerCatalog
    /// The path of the locked file (outside the folders a session can read).
    public var configPath: String
    /// Why the agent folder's `talos-app` entry is not Talos's own, or nil.
    public var talosEntryProblem: ([String: Any]) -> String?
    /// Main's: a folder with no `talos-app` entry is fine (a thread's plan is nil without one).
    public var optionalTalos = false
    public init(
      ctx: OsSandboxMcpHarden.Context, catalog: OwnerCatalog, configPath: String, optionalTalos: Bool = false,
      talosEntryProblem: @escaping ([String: Any]) -> String?
    ) {
      self.ctx = ctx
      self.catalog = catalog
      self.configPath = configPath
      self.optionalTalos = optionalTalos
      self.talosEntryProblem = talosEntryProblem
    }
  }

  /// The plan for a list (`allow` nil: every server the owner has, with the lock on only). nil when the agent folder has no `talos-app` definition
  /// to copy: a session without it cannot read its messages. With a `lock`, every server goes through `OsSandboxMcpHarden.harden` and the file is
  /// Talos's own locked one.
  public static func plan(
    allow: [String]?, lock: Lock? = nil, agentDir: String, cwd: String, home: String, claudeDir: String, talosHome: String, threadId: String,
    configDirSet: Bool = false, nyx: NyxEntry.Env? = nil
  ) -> Plan? {
    let agent = object(at: agentDir + "/.mcp.json")
    let talos = agent.flatMap { table($0["mcpServers"])[appName] }
    if talos == nil, lock?.optionalTalos != true { return nil }
    let fatal = talos.flatMap { lock?.talosEntryProblem($0) }
    let cat = lock?.catalog.entries ?? entries(cwd: cwd, home: home, claudeDir: claudeDir, configDirSet: configDirSet)
    let everything = allow == nil
    let names = allow ?? cat.keys.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
    var leftOut: [OsSandboxMcp.LeftOut] = []
    var servers: [String: Any] = talos.map { [appName: WorkerSpec.cleanMcpEntry($0)] } ?? [:]
    var allowed: [String] = []
    var missing: [String] = []
    var refused: [String] = []
    var unapproved: [String] = []
    var own: [String: String] = [:]
    for name in names where name != appName && !allowed.contains(name) && !missing.contains(name) && !refused.contains(name) && !unapproved.contains(name) {
      if isConnector(name) || neverOpen.contains(name) || isChannelPlugin(name) {
        refused.append(name)
        if lock != nil { leftOut.append(.init(name: name, why: "no session can have it")) }
        continue
      }
      if cat[name] == nil, lock?.catalog.skipped[name] != nil {
        refused.append(name)
        continue
      }
      guard let entry = cat[name] else {
        missing.append(name)
        continue
      }
      if entry.unfillable {
        refused.append(name)
        if lock != nil { leftOut.append(.init(name: name, why: "it names a plugin path Talos cannot fill in")) }
        continue
      }
      if entry.scope == "project" {
        let ok = lock.map { $0.catalog.approved(name) } ?? projectApproved(name, cwd: cwd, home: home, claudeDir: claudeDir, configDirSet: configDirSet)
        guard ok else {
          // a list names it, so the owner is told how to approve it; with no list it is simply not one of his servers
          if !everything { unapproved.append(name) }
          continue
        }
      }
      // whatever the definition says, nothing a worker must never get goes with it
      var def = WorkerSpec.cleanMcpEntry(entry.def)
      if let lock {
        if let why = pluginProblem(name, entry, lock.ctx) {
          refused.append(name)
          leftOut.append(.init(name: name, why: why))
          continue
        }
        switch OsSandboxMcpHarden.harden(def, lock.ctx) {
        case .why(let why):
          refused.append(name)
          leftOut.append(.init(name: name, why: why))
          continue
        case .ok(let d): def = d
        }
      }
      if entry.scope == "local" || entry.scope == "project" { own[name] = entry.scope }
      servers[name] = def
      allowed.append(name)
    }
    // Talos's own Nyx entry, for an agent the owner approved: it never comes from the owner's catalog, so no list or proposal can add it
    let nyxEntry = NyxEntry.build(
      talosHome: talosHome, agent: threadId, lock: lock.map { ($0.ctx.launcher, $0.ctx.mcpCwd) }, trusted: nyx?.trusted,
      writable: lock.map { $0.ctx.writable } ?? nyx?.writable)
    if let nyxEntry { servers[NyxEntry.server] = nyxEntry }
    // the servers that exist for main or for this folder, less the ones the list opens
    var known = Set(cat.keys).union(entries(cwd: agentDir, home: home, claudeDir: claudeDir, configDirSet: configDirSet).keys)
    known.subtract(allowed)
    known.remove(appName)
    var rules: [String] = []
    if !everything {
      rules = known.sorted().map { "mcp__\(prefix($0))__*" }
      rules += neverOpen.map { "mcp__\(prefix($0))__*" } + ["mcp__claude_ai_*"]
      var seen = Set<String>()
      rules = rules.filter { seen.insert($0).inserted }
    }
    if nyxEntry == nil, !rules.contains(NyxEntry.deny) { rules.append(NyxEntry.deny) }
    // every installed plugin whose servers are not on the list is off for this session
    let listed = Set(allowed.compactMap { n -> String? in
      let p = n.split(separator: ":", omittingEmptySubsequences: false)
      return p.count >= 3 && p[0] == "plugin" ? String(p[1]) : nil
    })
    let disabledPlugins = everything ? [] : installedPlugins(claudeDir: claudeDir).filter {
      !listed.contains($0.name) && !InstructionFiles.isPlugin(key: $0.key)
    }.map { $0.key }
    let refusal: String? = unapproved.isEmpty
      ? nil
      : unapproved.map {
        "`\($0)` is defined only in \(cwd)/.mcp.json and has not been approved for that folder, so this thread's session would not get it. Add it as your own for the folder: run `claude mcp add -s local \($0) …` there (or name it in enabledMcpjsonServers in your own ~/.claude/settings.json), then save the thread again. Approving it inside a Claude Code session there does not count: that answer is kept in the folder's .claude/settings.local.json, which a thread session does not load."
      }.joined(separator: " ")
    let data: Data
    if lock != nil {
      // locked: one canonical text, so the TypeScript twin writes the same bytes (keys sorted at every level, 2-space indent, trailing newline)
      data = Data(OsSandboxMcp.canonicalText(["mcpServers": servers]).utf8)
    } else {
      guard let d = try? JSONSerialization.data(withJSONObject: ["mcpServers": servers], options: [.sortedKeys]) else { return nil }
      data = d
    }
    var out = Plan(
      configPath: lock?.configPath ?? configPath(talosHome: talosHome, threadId: threadId), configJSON: data, allowed: allowed, missing: missing,
      refused: refused, denyRules: rules, ownFolder: own, refusal: refusal, disabledPlugins: disabledPlugins)
    if lock != nil {
      out.locked = true
      // a project server whose `.mcp.json` is where a session can write is named too (by name order, as the catalog gives them)
      out.leftOut = leftOut + (lock?.catalog.skipped ?? [:]).sorted { Array($0.key.utf16).lexicographicallyPrecedes(Array($1.key.utf16)) }.map { .init(name: $0.key, why: $0.value) }
      out.all = everything
    }
    out.fatal = fatal
    return out
  }

  /// Why a plugin's server cannot go in a locked file besides what `harden` says: it never runs for a messaging channel, and its folder must be one a
  /// session cannot write.
  private static func pluginProblem(_ name: String, _ e: Entry, _ ctx: OsSandboxMcpHarden.Context) -> String? {
    if isChannelPlugin(name) { return "it is a messaging channel" }
    // the plugin's own folders, for every kind of server: an http or sse entry has no CLAUDE_PLUGIN_ROOT, and its headersHelper runs unsandboxed
    var roots = e.roots ?? []
    if let root = (e.def["env"] as? [String: Any])?["CLAUDE_PLUGIN_ROOT"] as? String { roots.append(root) }
    if e.scope == "plugin", roots.contains(where: { r in OsSandboxFolder.inWritable(r, ctx.writable) }) {
      return "its plugin folder is where a session can write"
    }
    return nil
  }

  // MARK: writing it

  public enum WriteError: Error, Equatable, Sendable {
    case linkRefused(String)
    case failed(String)
  }

  private static func kind(_ path: String) -> mode_t? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    return st.st_mode & S_IFMT
  }

  /// The generated file: its folder is 0700 (made so, or made private again), the file is 0600 and replaces the old one whole. A link
  /// in the way, at the worker's folder, at `mcp/` or at the file itself, is refused before anything is written.
  public static func write(_ plan: Plan) throws {
    let dir = (plan.configPath as NSString).deletingLastPathComponent
    let parent = (dir as NSString).deletingLastPathComponent
    for p in [parent, dir, plan.configPath] {
      if kind(p) == S_IFLNK { throw WriteError.linkRefused(p) }
    }
    if let k = kind(plan.configPath), k != S_IFREG { throw WriteError.failed("not a regular file: \(plan.configPath)") }
    do {
      try FileManager.default.createDirectory(atPath: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    } catch {
      throw WriteError.failed("cannot make \(parent)")
    }
    if kind(dir) == nil, mkdir(dir, 0o700) != 0 { throw WriteError.failed("cannot make \(dir)") }
    guard kind(dir) == S_IFDIR, chmod(dir, 0o700) == 0 else { throw WriteError.failed("not a folder: \(dir)") }
    do {
      try AtomicFile.write(plan.configJSON, to: plan.configPath, mode: 0o600)
    } catch {
      throw WriteError.failed("cannot write \(plan.configPath)")
    }
  }
}
