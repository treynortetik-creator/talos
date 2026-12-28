import CryptoKit
import Foundation

/// A schedule card, or a permission question, on a Mac without a Talos server, as the small window shows it. Read from the bridge's own
/// binding (`GET /card`); the hash that is signed is worked out here from that same text, so a yes counts only for what stood in the window.
public struct LocalCard: Equatable, Sendable {
  public var id: String
  public var payloadHash: String
  public var title: String
  /// When it runs, when next, and where the result goes.
  public var facts: String
  public var warning: String?
  /// Everything else on the card: the words the job starts with, and every setting. Shown whole, in a part that scrolls.
  public var details: String
  public var yes: String
  public var no: String
  /// The person was just talking about it: shown also in quiet hours.
  public var fromChat: Bool
  /// The agent stands still until this is answered: shown also in quiet hours, and the ✕ is a no.
  public var isPermission = false
  /// What Talos itself saw in the call, one line each, above the part that scrolls. Not signed: it comes beside the binding.
  public var seen: [String] = []

  /// nil: no card waits, or it cannot be read whole (then nothing is shown and nothing can be answered).
  public static func read(_ json: String) -> LocalCard? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any], let c = o["card"] as? [String: Any],
      let kind = c["kind"] as? String, kind == "schedule" || kind == "permission", let id = c["id"] as? String, let title = c["title"] as? String,
      let rows = c["destination"] as? [[String: Any]], let fields = c["fields"] as? [[String: Any]],
      let yes = c["primary_label"] as? String, let no = c["kill_label"] as? String,
      let spec = try? SpecJSON.parse(JSONSerialization.data(withJSONObject: c)), let canonical = try? JCS.text(spec)
    else { return nil }
    var facts: [String] = [], rest: [String] = []
    for r in rows {
      guard let label = r["label"] as? String, let value = r["value"] as? String else { return nil }
      if label == "Next", let at = ISOTime.parse(value) {
        facts.append("Next: \(Date(timeIntervalSince1970: at).formatted(date: .abbreviated, time: .shortened))")
      } else if ["Runs", "When", "Posts to"].contains(label) {
        facts.append("\(label): \(value)")
      } else {
        rest.append("\(label): \(value)")
      }
    }
    if kind == "permission" {
      // missing or in a form this app does not know: the question stands there all the same
      let beside = o["seen"] as? [String: Any]
      let finds = (beside?["finds"] as? [Any])?.compactMap { $0 as? String } ?? []
      return permission(id: id, title: beside?["title"] as? String ?? title, yes: yes, card: c, fields: fields, finds: finds, canonical: canonical)
    }
    var details: [String] = []
    // a new job's own words first: the body begins with its settings
    if let change = (c["payload"] as? [String: Any])?["change"] as? [String: Any], let prompt = (change["draft"] as? [String: Any])?["prompt"] as? String {
      details.append("What it does:\n\(prompt)")
    }
    if let body = c["body"] as? String { details.append(body) }
    details.append(rest.joined(separator: "\n"))
    if let summary = c["summary"] as? String { details.append("Why: \(summary)") }
    for f in fields {
      guard let label = f["label"] as? String, let value = f["value"] as? String else { return nil }
      details.append("\(label):\n\(value)")
    }
    return LocalCard(
      id: id, payloadHash: hash(canonical), title: shown(title), facts: shown(facts.joined(separator: "\n")),
      warning: (c["warning"] as? String).map(shown), details: shown(details.joined(separator: "\n\n")), yes: shown(yes),
      no: no == "Kill new job" ? "Don't make it" : no == "Kill change" ? "Don't change it" : shown(no), fromChat: c["origin"] as? String == "chat")
  }

  /// What the agent wants to do, in words, then the call itself, whole. nil when the card has anything this window does not know how to show.
  private static func permission(id: String, title: String, yes: String, card c: [String: Any], fields: [[String: Any]], finds: [String], canonical: String)
    -> LocalCard?
  {
    guard let body = c["body"] as? String, let p = c["payload"] as? [String: Any], p["opens"] == nil,
      let tool = p["tool_name"] as? String ?? (p["oversize"] as? Bool == true ? "" : nil),
      (c["destination"] as? [Any])?.isEmpty == true, (c["attachments"] as? [Any])?.isEmpty == true, c["summary"] == nil
    else { return nil }
    // more than the window has room for: the rest stands first in the part that scrolls, so the buttons stay on the screen
    var details = finds.count > seenMax ? ["Talos also saw:\n" + finds.dropFirst(seenMax).joined(separator: "\n")] : []
    for f in fields {
      guard let label = f["label"] as? String, let value = f["value"] as? String else { return nil }
      if !value.isEmpty { details.append("\(f["key"] as? String == "summary" ? "Your agent says" : label):\n\(value)") }
    }
    // over 20,000 characters the bridge cuts it (`oversize`)
    details.append("\(p["oversize"] as? Bool == true ? "The start of it" : "Exactly this")\(tool.isEmpty ? "" : " (\(tool))"):\n\(body)")
    return LocalCard(
      id: id, payloadHash: hash(canonical), title: permissionTitles[tool] ?? shown(title), facts: permissionFacts,
      warning: (c["warning"] as? String).map { shown($0.replacingOccurrences(of: defaultNo, with: "Read this one carefully before you allow it.")) },
      details: shown(details.joined(separator: "\n\n")), yes: shown(yes), no: "Don't allow", fromChat: false, isPermission: true,
      seen: finds.prefix(seenMax).map(shown))
  }
  private static let seenMax = 6
  /// The bridge's fixed note (`PERMISSION_DEFAULT_NO_WARNING`); the app's page puts the same words in its place (`PERMISSION_DEFAULT_NO_TEXT`).
  private static let defaultNo =
    "Claude Code asks you to look closely at this one, so it is not approved from a notification and Deny comes first."
  /// Plain words for Claude's own tools; any other call has the page's title, which the bridge sends beside the card. The tool's own name stands in the part that scrolls.
  private static let permissionTitles = [
    "Bash": "Run a command on this Mac?", "Write": "Write a file on this Mac?", "Edit": "Change a file on this Mac?",
    "MultiEdit": "Change a file on this Mac?", "NotebookEdit": "Change a file on this Mac?", "Read": "Read a file on this Mac?",
    "WebFetch": "Open a web page?", "WebSearch": "Search the web?",
  ]
  private static func hash(_ canonical: String) -> String {
    "sha256:" + SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
  }
  private static func shown(_ s: String) -> String { folded(s).components(separatedBy: "\n").map(DialogVisibleText.show).joined(separator: "\n") }
  /// More than three empty lines in a row, also ones a change marks with + or -, are one line with their number: no words stand far below.
  private static func folded(_ s: String) -> String {
    var out: [String] = [], empty: [String] = []
    func close() {
      out += empty.count > 3 ? ["\u{27E8}\(empty.count) lines\u{27E9}"] : empty
      empty = []
    }
    for line in s.components(separatedBy: "\n") {
      let rest = line.drop { $0 == "+" || $0 == "-" }
      if line.count - rest.count <= 1, rest.unicodeScalars.allSatisfy({ $0 == " " || $0 == "\t" }) {
        empty.append(line)
      } else {
        close()
        out.append(line)
      }
    }
    close()
    return out.joined(separator: "\n")
  }

  public static let permissionFacts = "It waits for your answer. Your yes counts for this one time."
  public static let header = "Your agent asks"
  public static let more = "Scroll down: there is more."
  public static let failed = "That didn't work. Nothing was saved. Try again, or ask your agent again."
  public static let permissionFailed = "That didn't work. Try again, or ask your agent again."
  /// `clickDelay` and what counts as a real click are the needs-you popup's own rules.
  public static func takesClick(shownFor seconds: Double, sending: Bool) -> Bool { !sending && seconds >= NeedsYouPopupCoordinator.clickDelay }
}

/// What the chat on a Mac without a server says while its window is not in front.
public struct LocalNews: Sendable {
  private var last: String?
  private var known = false
  public init() {}

  /// Whether `history` ends with something new from the agent. The first look only learns where the chat stands.
  public mutating func isNew(_ history: String) -> Bool {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(history.utf8))) as? [String: Any], let rows = o["messages"] as? [[String: Any]]
    else { return false }
    let id = rows.last { $0["author"] as? String == "agent" && $0["kind"] as? String != "card" }?["id"] as? String
    defer { (last, known) = (id, true) }
    return known && id != nil && id != last
  }
}
