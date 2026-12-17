import Foundation

/// "Add Nyx to agents" on the Mac: the `talos-nyx` MCP entry a launch gets for an agent the owner approved, the rules around it, and what a
/// session's start shows of it. The twin of apps/bridge/src/nyx-agents/entry.ts and files.ts. The bridge writes `nyx-agents.json` (who is
/// approved) and the saved address in `config.json`; this reads them at each launch. The entry holds no token: Claude Code runs the headers
/// helper (a TypeScript program of the bridge) at each connect, and the helper asks the live bridge.
public enum NyxEntry {
  public static let server = "talos-nyx"
  /// The deny for an agent that is not approved: the entry's own name keeps it apart from a `nyx` server the owner added himself.
  public static let deny = "mcp__\(server)__*"
  static let tools = ["nyx_search", "nyx_open"]
  /// The two read tools an approved agent needs no prompt for.
  public static let allow = tools.map { "mcp__\(server)__\($0)" }
  /// Main's extra launch file when the extra lock is off: one more `--mcp-config`, which adds to the servers Claude Code already has.
  public static let mainFile = "nyx-main.json"
  static let approvedFile = "nyx-agents.json"
  static let seenFile = "nyx-agents-seen.json"

  /// What a launch plan needs to build the entry besides the Talos home: the recorded bridge (nil: none, so no entry) and, for a start with no
  /// extra lock, the folders a session can write (nil: the shared temp folders). A locked start uses the lock context's own list instead.
  public struct Env: Sendable {
    public var trusted: OsSandbox.TrustedBridge?
    public var writable: [String]?
    public init(trusted: OsSandbox.TrustedBridge?, writable: [String]? = nil) {
      self.trusted = trusted
      self.writable = writable
    }
  }

  // MARK: what the owner approved

  private static func table(_ path: String) -> [String: Any] {
    FileManager.default.contents(atPath: path).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
  }

  /// Approved when the agent's key exists in `<home>/nyx-agents.json` (`main` or a thread id).
  public static func isApproved(talosHome: String, agent: String) -> Bool {
    table(talosHome + "/" + approvedFile)[agent] != nil
  }

  /// The two read tools' rules for an approved scope, else none.
  public static func allowRules(talosHome: String, scope: String) -> [String] {
    isApproved(talosHome: talosHome, agent: scope) ? allow : []
  }

  /// The saved Nyx address (`memory.nyx_url` in config.json).
  static func savedUrl(talosHome: String) -> String? {
    ((table(talosHome + "/config.json")["memory"] as? [String: Any])?["nyx_url"]) as? String
  }

  // MARK: the entry

  /// Why the helper's own files cannot be trusted to run as written, or nil. The rule of the `talos-app` entry's check: the bun may not sit in a
  /// shared temp folder, and the bun, the bunfig and the helper must all be outside every folder a session can write (`writable`; nil: only the
  /// shared temp folders count).
  /// `talosHome`, `agent` and `lock` are the other words the entry quotes: with all of them given, nil means `build` can write the line.
  public static func problem(
    trusted: OsSandbox.TrustedBridge?, writable: [String]?, talosHome: String? = nil, agent: String? = nil, lock: (launcher: String, cwd: String)? = nil
  ) -> String? {
    guard let trusted else { return "Talos can't confirm which bridge this computer runs (the guards aren't installed)." }
    if trusted.bunInTemp { return "Talos's program is in a shared temp folder, so Talos will not run Nyx's helper from it." }
    let roots = writable ?? OsSandboxFolder.tempRoots()
    for (what, file) in [("bun", trusted.bun), ("bunfig", bunfig(trusted)), ("helper", helper(trusted))]
    where OsSandboxFolder.inWritable(file, roots) {
      return "Talos's \(what) is in a folder a session can write, so Talos will not run Nyx's helper from it."
    }
    let quoted: [(String, String?)] = [
      ("lock launcher path", lock?.launcher), ("lock folder path", lock?.cwd), ("bun path", trusted.bun), ("bunfig path", bunfig(trusted)),
      ("helper path", helper(trusted)), ("Talos home path", talosHome), ("agent name", agent),
    ]
    for (what, word) in quoted {
      if let word, let c = ShellLine.readChar(word) {
        return "Talos's \(what) has a character a shell reads (\(jsonString(String(c)))), so Talos will not run Nyx's helper from it."
      }
    }
    return nil
  }

  private static func bunfig(_ t: OsSandbox.TrustedBridge) -> String { (t.bridgeDir as NSString).appendingPathComponent("bunfig.toml") }
  private static func helper(_ t: OsSandbox.TrustedBridge) -> String {
    (t.bridgeDir as NSString).appendingPathComponent("src/nyx-agents/header-helper.ts")
  }

  private static func origin(_ url: String) -> String? {
    guard let c = URLComponents(string: url), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
      let host = c.host?.lowercased(), !host.isEmpty
    else { return nil }
    var out = scheme + "://" + (host.contains(":") ? "[\(host)]" : host)
    if let p = c.port, !(scheme == "https" && p == 443), !(scheme == "http" && p == 80) { out += ":\(p)" }
    return out
  }

  /// The entry for `agent`, or nil when no address is saved or it does not parse, the agent is not approved, `problem` says no, or a word of the
  /// command would be read by a shell (a plain space is quoted). `lock` is the extra lock's launcher and folder: Claude Code runs the helper through them there, as for any
  /// locked helper. `writable`: the folders a session can write (a locked start's own list; nil: the shared temp folders).
  public static func build(
    talosHome: String, agent: String, lock: (launcher: String, cwd: String)? = nil, trusted: OsSandbox.TrustedBridge?, writable: [String]? = nil
  ) -> [String: Any]? {
    guard let url = savedUrl(talosHome: talosHome), let trusted, isApproved(talosHome: talosHome, agent: agent) else { return nil }
    if problem(trusted: trusted, writable: writable, talosHome: talosHome, agent: agent, lock: lock) != nil { return nil }
    guard let origin = origin(url) else { return nil }
    let words =
      (lock.map { [$0.launcher, $0.cwd, "--"] } ?? [])
      + [trusted.bun, "--no-env-file", "--config=" + bunfig(trusted), helper(trusted), "--home", talosHome, "--agent", agent]
    let quoted = words.compactMap(ShellLine.quote)
    if quoted.count != words.count { return nil }
    return ["type": "http", "url": origin + "/mcp", "headersHelper": quoted.joined(separator: " ")]
  }

  private static func jsonString(_ s: String) -> String {
    (try? JSONSerialization.data(withJSONObject: s, options: [.fragmentsAllowed, .withoutEscapingSlashes])).map { String(decoding: $0, as: UTF8.self) }
      ?? "\"\""
  }

  /// Main's `nyx-main.json` text (the extra lock off): only this server, the entry's keys in the bridge's order.
  public static func mainFileText(_ entry: [String: Any]) -> String {
    let body = ["type", "url", "headersHelper"].map { "\(jsonString($0)):\(jsonString(entry[$0] as? String ?? ""))" }.joined(separator: ",")
    return "{\"mcpServers\":{\(jsonString(server)):{\(body)}}}"
  }

  // MARK: what a start shows

  /// What the last session start showed of Nyx for one agent (`nyx-agents-seen.json`).
  public struct Seen: Equatable, Sendable {
    public var state: String
    public var why: String?
    public var tools: [String]?
    public init(state: String, why: String? = nil, tools: [String]? = nil) {
      self.state = state
      self.why = why
      self.tools = tools
    }
  }

  /// `on` only when the session shows the server connected and the search tool in its tool list; anything else is `failed` (or `pending`), with words.
  public static func readback(_ message: [String: Any]) -> Seen {
    let prefix = "mcp__\(server)__"
    let names = (message["tools"] as? [Any] ?? []).compactMap { $0 as? String }
    let ours = names.filter { $0.hasPrefix(prefix) }.map { String($0.dropFirst(prefix.count)) }
    let found = (message["mcp_servers"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }.first { $0["name"] as? String == server }
    guard let found else { return Seen(state: "failed", why: "The session started without Nyx.") }
    let status = found["status"] as? String
    if status == "connected", names.contains(allow[0]) { return Seen(state: "on", tools: ours) }
    if status == "pending" { return Seen(state: "pending", why: "Added, not verified: the session was still connecting to Nyx.") }
    switch status {
    case "failed": return Seen(state: "failed", why: "The session could not connect to Nyx.")
    case "needs-auth": return Seen(state: "failed", why: "Nyx did not accept the sign-in.")
    default: return Seen(state: "failed", why: "Nyx was not connected when the session started.")
    }
  }

  /// A session's start message, kept for an approved agent only (the bridge's list reads it). Never throws: a start must not fail on it.
  public static func noteInit(talosHome: String, agent: String, init message: [String: Any]) {
    guard message["type"] as? String == "system", message["subtype"] as? String == "init",
      isApproved(talosHome: talosHome, agent: agent)
    else { return }
    let seen = readback(message)
    var rec: [String: Any] = ["state": seen.state]
    if let why = seen.why { rec["why"] = why }
    if let tools = seen.tools { rec["tools"] = tools }
    var all = table(talosHome + "/" + seenFile)
    all[agent] = rec
    guard let data = try? JSONSerialization.data(withJSONObject: all, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
    try? AtomicFile.write(data, to: talosHome + "/" + seenFile, mode: 0o600)
  }
}
