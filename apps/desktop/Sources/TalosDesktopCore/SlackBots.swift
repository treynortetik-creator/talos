import Foundation

/// Settings, Advanced, "Slack bots" (#1812): what the section shows, and what a Save or a Remove runs. All pure. The token itself is
/// never in anything here: it goes through the pty the app opens for `talos-app slack bot-token <connection>`, and nowhere else.
public enum SlackBots {
  /// Listed in the user agent (`TalosFeatures/…`) so the page offers "Set it up in Mac Permissions & Startup on this Mac."
  public static let feature = "slack-bot-token"

  /// What the CLI prints when it is ready to read the token (the terminal's echo is already off by then).
  public static let prompt = "Paste the bot token (it won't show):"

  public enum Status: String, Equatable, Sendable { case none, set, invalid }

  public struct Row: Equatable, Sendable {
    public var id: String
    public var name: String
    public var status: Status
  }

  public static func statusWords(_ s: Status) -> String {
    switch s {
    case .none: return "Not set up: replies need a card from you and the bot can't send yet"
    case .set: return "Ready: replies go out as the bot"
    case .invalid: return "The token stopped working: paste a new one"
    }
  }

  /// The rows for the bridge's config.json, or nil when there is no `slack_reply` object (the bridge does not support it, so the
  /// section is not shown). `{ "slack_reply": { "<conn>": { "name": …, "status": "none" | "set" | "invalid" } } }`, sorted by name.
  /// An id that could pass for an option (a leading dash) or holds anything but plain characters gets no row: it ends up in argv.
  public static func rows(fromConfig data: Data?) -> [Row]? {
    guard let data, let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let all = root["slack_reply"] as? [String: Any]
    else { return nil }
    let rows: [Row] = all.compactMap { id, v in
      guard validId(id), let o = v as? [String: Any] else { return nil }
      let name = (o["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
      return Row(id: id, name: name, status: (o["status"] as? String).flatMap(Status.init(rawValue:)) ?? .none)
    }
    return rows.sorted { ($0.name, $0.id) < ($1.name, $1.id) }
  }

  static func validId(_ id: String) -> Bool {
    guard let f = id.unicodeScalars.first, f != "-", id.utf8.count <= 128 else { return false }
    return id.unicodeScalars.allSatisfy {
      ($0.value < 128) && (CharacterSet.alphanumerics.contains($0) || "-_.:".unicodeScalars.contains($0))
    }
  }

  /// The arguments after the talos-app command. No token, ever.
  public static func args(connection: String, remove: Bool) -> [String] {
    ["slack", "bot-token", connection] + (remove ? ["--remove"] : [])
  }

  /// The child's environment: the app's own, scrubbed like the agent's, and without the two markers the bridge refuses the op for
  /// (a Claude Code session, a worker thread). Never holds the token.
  public static func childEnv(_ env: [String: String]) -> [String: String] {
    var e = ClaudeEnvScrub.scrub(env)
    for k in ["CLAUDECODE", "TALOS_APP_WORKER_NONCE"] { e[k] = nil }
    return e
  }

  /// The one line the CLI printed: what is left after the prompt and the terminal's own marks, last non-empty line. `secret`, if it
  /// somehow came back through the terminal, is blanked out first.
  public static func outputLine(_ text: String, secret: String? = nil) -> String {
    var t = text
    if let s = secret, !s.isEmpty { t = t.replacingOccurrences(of: s, with: "…") }
    if let r = t.range(of: prompt, options: .backwards) { t = String(t[r.upperBound...]) }
    t = t.replacingOccurrences(of: "\u{1B}\\[[0-9;?]*[ -/]*[@-~]", with: "", options: .regularExpression)
    let lines = t.replacingOccurrences(of: "\r", with: "\n").split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
    return lines.last { !$0.isEmpty } ?? ""
  }

  public static let couldNotRun = "Couldn't run talos-app, so nothing was saved."
  public static let noPrompt = "talos-app did not ask for the token, so nothing was sent."
  public static let timedOut = "talos-app did not finish in time. The token may or may not be saved: check the status above."
  public static let nothingToSave = "Paste the bot token first."

  /// What the secure field holds. `take()` is the only way out: it trims, hands the bytes over and empties the field in the same
  /// step, so the field is empty after Save whatever comes next (an empty box, a refusal, a failure, a success).
  public struct TokenDraft: Equatable, Sendable {
    public var text = ""
    public init(text: String = "") { self.text = text }
    public var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    public mutating func take() -> [UInt8] {
      let bytes = Array(text.trimmingCharacters(in: .whitespacesAndNewlines).utf8)
      text = ""
      return bytes
    }
  }

  /// Remove has nothing to remove when no token is set up.
  public static func canRemove(_ s: Status) -> Bool { s != .none }
  public static let removeTitle = "Remove this bot's token?"
  public static let removeBody = "Replies from this bot stop going out until you paste a new token."
}
