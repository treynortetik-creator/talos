import CryptoKit
import Foundation

/// The owner's stored "Always allow" tool rules in a thread session's or Main's settings (`permissions.allow`), and the check that
/// the finished settings carry exactly the allow rules the supervisor wrote. The Mac's twin of apps/bridge/src/always-rules.ts,
/// supervisor/worker-allow.ts, guards/main-launch.ts's part of it, the grant check in tripwire.ts and the list's reading in packages/protocol always-allow-tools.ts; both
/// sides run the vectors in Tests/Fixtures/always-allow-rules.json. The rules are Claude Code's own rule strings, so Claude Code's
/// engine alone decides which call they cover. config.json and tripwire.json are read at each start, so a rule the owner removed is
/// gone from the next file written. Anything that cannot be read or is not as expected gives no rule: that session asks.
///
/// Rules and their repeats are compared by bytes, as JavaScript compares them: Swift's `==` calls two spellings of one letter equal.
public enum WorkerAlwaysRules {
  /// The main session's scope: a thread with this id is never handed those rules.
  static let mainScope = "main"
  static let listMax = 50
  static let toolMax = 64
  static let contentMax = 160

  struct Entry {
    var tool: String
    var content: String
    var scope: String
  }

  /// The rules for thread `threadId`'s session, in list order: its own scope, and only the entries the owner granted.
  public static func rules(talosHome: String, threadId: String) -> [String] {
    threadId == mainScope ? [] : stored(talosHome: talosHome, scope: threadId, asFlags: false)
  }

  /// The rules for Main's start: the `main` scope. `asFlags`: for the command line, where a single-`/` file rule means the project
  /// and goes in too, and only a rule that reads back as itself there does (`flagSafe`).
  static func mainRules(talosHome: String, asFlags: Bool = false) -> [String] {
    let out = stored(talosHome: talosHome, scope: mainScope, asFlags: asFlags)
    return asFlags ? out.filter(flagSafe) : out
  }

  /// `Tool(content)` with no other bracket in the content. Claude Code's flag parser ends a rule at the first `)`, ignores
  /// backslashes and splits on spaces and commas, so any other rule could become a bare tool allow the owner never granted.
  static func flagSafe(_ rule: String) -> Bool {
    let bytes = Array(rule.utf8)
    guard let open = bytes.firstIndex(of: UInt8(ascii: "(")) else { return false }
    return bytes.last == UInt8(ascii: ")")
      && !bytes[(open + 1)..<(bytes.count - 1)].contains { $0 == UInt8(ascii: "(") || $0 == UInt8(ascii: ")") }
  }

  /// The stored rules, then Nyx's two read tools when the owner approved this scope for Nyx (they ask no card), none of them twice.
  private static func stored(talosHome: String, scope: String, asFlags: Bool) -> [String] {
    withNyx(owned(talosHome: talosHome, scope: scope, asFlags: asFlags), talosHome: talosHome, scope: scope)
  }

  /// `rules` with the two Nyx read-tool rules added after them when `scope` (`main` or a thread id) is approved, skipping any already there.
  static func withNyx(_ rules: [String], talosHome: String, scope: String) -> [String] {
    var seen = Set(rules.map { Data($0.utf8) })
    return rules + NyxEntry.allowRules(talosHome: talosHome, scope: scope).filter { seen.insert(Data($0.utf8)).inserted }
  }

  private static func owned(talosHome: String, scope: String, asFlags: Bool) -> [String] {
    guard let config = object(talosHome + "/config.json") else { return [] }
    let list = entries(config["always_allow_tools"])
    guard !list.isEmpty else { return [] }
    let granted = Set((object(talosHome + "/tripwire.json")?["granted_tools"] as? [Any] ?? []).compactMap { $0 as? String })
    var out: [String] = []
    var seen = Set<Data>()
    for e in list where e.scope == scope && (asFlags || !projectRelative(e)) {
      guard let hash = grantHash(e), granted.contains(hash), let rule = ruleString(tool: e.tool, content: e.content),
        seen.insert(Data(rule.utf8)).inserted
      else { continue }
      out.append(rule)
    }
    return out
  }

  /// The rule as Claude Code reads it: `Tool(content)`, with a backslash, `(` and `)` in the content escaped. Scalar by scalar: a
  /// bracket followed by a combining mark is still a bracket. nil for a tool name that is not a plain name, or no content.
  public static func ruleString(tool: String, content: String) -> String? {
    let name = Array(tool.utf8)
    func letter(_ b: UInt8) -> Bool { (0x41...0x5A).contains(b) || (0x61...0x7A).contains(b) }
    guard let first = name.first, letter(first), name.count <= toolMax,
      name.allSatisfy({ letter($0) || (0x30...0x39).contains($0) || "_.-".utf8.contains($0) }), !content.isEmpty
    else { return nil }
    var escaped = String.UnicodeScalarView()
    for s in content.unicodeScalars {
      if s == "\\" || s == "(" || s == ")" { escaped.append("\\") }
      escaped.append(s)
    }
    return "\(tool)(\(String(escaped)))"
  }

  // MARK: the stored list

  private static func object(_ path: String) -> [String: Any]? {
    FileManager.default.contents(atPath: path).flatMap(SettingsJSON.object)
  }

  /// The list as the bridge reads it, one entry at a time: an entry that is not valid is dropped, a repeat keeps its first, and
  /// entries past `listMax` are ignored. Anything that is not a list reads as none.
  static func entries(_ raw: Any?) -> [Entry] {
    var out: [Entry] = []
    var seen = Set<Data>()
    for x in raw as? [Any] ?? [] {
      guard let d = x as? [String: Any], Set(d.keys) == ["tool", "content", "scope", "added_at"],
        let tool = d["tool"] as? String, let content = d["content"] as? String, let scope = d["scope"] as? String,
        let added = d["added_at"] as? String, isTimestamp(added), scope == mainScope || WorkerSpec.isThreadId(scope),
        offerable(tool: tool, content: content), ruleString(tool: tool, content: content) != nil
      else { continue }
      // no part can hold a NUL (`offerable` and the checks above refuse controls), so the joined key is one entry's alone
      guard seen.insert(Data("\(tool)\u{0}\(content)\u{0}\(scope)".utf8)).inserted else { continue }
      if out.count >= listMax { break }
      out.append(Entry(tool: tool, content: content, scope: scope))
    }
    return out
  }

  /// An ISO date and time with seconds and `Z` or an offset, on a day that exists (the protocol's `IsoTs`).
  private static let timestamp: NSRegularExpression? = {
    let day =
      "(?:(?:[0-9][0-9][2468][048]|[0-9][0-9][13579][26]|[0-9][0-9]0[48]|[02468][048]00|[13579][26]00)-02-29|[0-9]{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12][0-9]|3[01])|(?:0[469]|11)-(?:0[1-9]|[12][0-9]|30)|02-(?:0[1-9]|1[0-9]|2[0-8])))"
    let hour = "(?:[01][0-9]|2[0-3]):[0-5][0-9]"
    return try? NSRegularExpression(pattern: "\\A\(day)T\(hour):[0-5][0-9](?:\\.[0-9]+)?(?:Z|[+-]\(hour))\\z")
  }()

  static func isTimestamp(_ s: String) -> Bool {
    timestamp?.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
  }

  /// A rule Talos would have offered (the protocol's `cleanSessionRules`): within the limits, nothing hidden or drawn as a gap, and
  /// something literal before the first wildcard.
  static func offerable(tool: String, content: String) -> Bool {
    guard !tool.isEmpty, tool.unicodeScalars.count <= toolMax, content.unicodeScalars.count <= contentMax else { return false }
    for text in [tool, content] {
      if DialogVisibleText.hides(text) || text.unicodeScalars.contains(where: { gaps.contains($0.value) }) { return false }
    }
    var body = Substring(content)
    if content.utf8.count >= 7, String(decoding: content.utf8.prefix(7), as: UTF8.self).lowercased() == "domain:" {
      body = Substring(String(decoding: content.utf8.dropFirst(7), as: UTF8.self))
    }
    return body.unicodeScalars.prefix { $0 != "*" && $0 != "?" }
      .contains { !$0.properties.isWhitespace && $0 != ":" && $0 != "/" }
  }

  /// `PERMISSION_EXTRA_MARKED`: blanks that draw as a gap.
  private static let gaps: Set<UInt32> = Set([0x00A0, 0x1680, 0x202F, 0x205F, 0x3000] + Array(0x2000...0x200A))

  /// The hash the bridge records when the owner's own tap grants a rule (tripwire.ts `toolRuleHash`).
  private static func grantHash(_ e: Entry) -> String? {
    let value = SpecJSON.object([.init("tool", .str(e.tool)), .init("content", .str(e.content)), .init("scope", .str(e.scope))])
    return (try? JCS.text(value)).map { SHA256.hash(data: Data($0.utf8)).map { String(format: "%02x", $0) }.joined() }
  }

  /// A file tool's rule whose path starts with one `/`: in a `--settings` file Claude Code reads that against the file's own folder, so
  /// it is left out (the session asks for it).
  private static func projectRelative(_ e: Entry) -> Bool {
    let fileTools: Set<String> = ["Read", "Glob", "Grep", "Edit", "Write", "MultiEdit", "NotebookEdit"]
    return fileTools.contains(e.tool) && e.content.utf8.first == UInt8(ascii: "/") && e.content.utf8.dropFirst().first != UInt8(ascii: "/")
  }

  // MARK: the session's settings

  /// `settings` with `rules` added to `permissions.allow` (a union); nil when what is there is not a list of rules.
  static func adding(_ rules: [String], to settings: [String: Any]) -> [String: Any]? {
    if rules.isEmpty { return settings }
    var perms = settings["permissions"] as? [String: Any] ?? [:]
    var have: [String] = []
    if let existing = perms["allow"] {
      guard let list = existing as? [String] else { return nil }
      have = list
    }
    var seen = Set(have.map { Data($0.utf8) })
    for r in rules where seen.insert(Data(r.utf8)).inserted { have.append(r) }
    perms["allow"] = have
    var out = settings
    out["permissions"] = perms
    return out
  }

  /// The allow rules the owner's installed guards file carries (they ride in every session's settings as they are); none when there is
  /// no file or it cannot be read.
  static func guardsAllow(talosHome: String) -> [String] {
    guard case .rules(_, let permissions) = GuardsSettings.load(talosHome: talosHome) else { return [] }
    return allowStrings(permissions)
  }

  /// The rule strings in one settings file's `permissions`.
  static func allowStrings(_ permissions: Any?) -> [String] {
    ((permissions as? [String: Any])?["allow"] as? [Any] ?? []).compactMap { $0 as? String }
  }

  /// Why `settings`' `permissions.allow` is not exactly `expected` (as a set, by bytes); nil when it is.
  static func allowProblem(_ settings: [String: Any], expected: [String]) -> String? {
    var have: [String] = []
    if let existing = (settings["permissions"] as? [String: Any])?["allow"] {
      guard let list = existing as? [String] else { return "permissions.allow is not a list of rules" }
      have = list
    }
    let got = Set(have.map { Data($0.utf8) })
    let want = Set(expected.map { Data($0.utf8) })
    if let extra = have.first(where: { !want.contains(Data($0.utf8)) }) {
      return "permissions.allow carries a rule the supervisor did not write: \(extra)"
    }
    if let lost = expected.first(where: { !got.contains(Data($0.utf8)) }) {
      return "permissions.allow lost a rule the supervisor wrote: \(lost)"
    }
    return nil
  }
}
