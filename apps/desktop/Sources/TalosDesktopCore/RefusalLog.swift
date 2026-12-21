import Foundation

/// Says a refused key once per change of state, not once per tick (issue 1586). A pointer the guard refuses for a reason that will not
/// change by itself (a row under the box) is looked at again every tick, which is right (the look is how a change is found, and the
/// deaf-thread alarm counts it), but the audit line for the same refusal (same fields: the thread or session, the intent, the reason)
/// said once is enough. The repeats are counted and told with the line that ends the run: a key going, or a different refusal.
public struct RefusalLog: Sendable {
  /// One audit line to write: an event name and its fields (`count` is added to the closing line).
  public struct Say: Equatable, Sendable {
    public let event: String
    public let fields: [String: String]

    /// The worker log's one line for it: the event, then its fields in the order the log has always had them (`parts` last, already one
    /// quoted value: `RefusalLog.partsText`).
    public var line: String {
      let kv = ["thread", "intent", "why", "count", "still", "parts"].compactMap { k in
        fields[k].map { "\(k)=\($0)" }
      }.joined(separator: " ")
      return "\(event) \(kv)"
    }
  }

  public private(set) var current: [String: String]?
  /// Repeats not yet said (since the last line of this run).
  public private(set) var repeats = 0
  /// Refusals in this run, the first included.
  private var ticks = 0
  /// A refusal that never ends is not silent: every this many refusals a `still=1` summary says the count so far (about 10 minutes of ticks).
  public static let summaryEvery = 600
  /// A refusal run this long (about 5 minutes of ticks: the same as the deaf-thread alarm's Needs you at 5 minutes, past any blip) says the
  /// refused status parts once (`partsText`, issue 2105): the shape line alone could not say what Claude Code drew there.
  public static let rowTextAfter = 300
  /// The most parts said, and the longest one (code points).
  public static let partsMax = 2
  public static let partTextMax = 24
  private var rowSaid = false

  public init() {}

  /// The guard refused a key, `fields` naming it (thread or session, intent, why). Returns the lines to write, in order.
  public mutating func refused(_ fields: [String: String]) -> [Say] {
    if fields == current {
      repeats += 1
      ticks += 1
      guard ticks % Self.summaryEvery == 0 else { return [] }
      defer { repeats = 0 }
      return [Say(event: "key_refused_repeats", fields: fields.merging(["count": String(repeats), "still": "1"]) { $1 })]
    }
    let closing = endRun()
    current = fields
    ticks = 1
    return closing + [Say(event: "key_refused", fields: fields)]
  }

  /// The refused status parts, once per run and only when the run has lasted `rowTextAfter` refusals: the line to write, or nil. At most
  /// `partsMax` parts, each as its shape and, when it is lower-case ASCII only (the shape of every part Talos could allow), its text with
  /// anything token-like masked (`masked`) and cut to `partTextMax`; any other part is its shape alone. The field is one quoted value
  /// (`WorkerNotice.logValue`: one line, no inner quote), so no part can forge a field or a line. `parts` is read only when it is due.
  public mutating func partsText(_ parts: @autoclosure () -> [(shape: String, part: String)]) -> Say? {
    guard let f = current, ticks >= Self.rowTextAfter, !rowSaid else { return nil }
    let said = parts().prefix(Self.partsMax).map { p -> String in
      guard Self.plainPart(p.part) else { return p.shape }
      return p.shape + " " + String(Self.masked(p.part).prefix(Self.partTextMax))
    }
    guard !said.isEmpty else { return nil }
    rowSaid = true
    return Say(event: "key_refused_parts", fields: f.merging(["parts": "\"" + WorkerNotice.logValue(said.joined(separator: " | ")) + "\""]) { $1 })
  }

  /// Only ASCII lower case, digits, spaces and punctuation (no upper case, no control character, nothing beyond ASCII) may be said as text.
  static func plainPart(_ s: String) -> Bool {
    s.unicodeScalars.allSatisfy { ($0.value >= 0x20 && $0.value <= 0x7E && !(0x41...0x5A).contains($0.value)) }
  }

  /// `s` with the invite codes (`JoinRedact`), email-like text, the value of a `key=value` or `key: value` (8 or more characters) and every run
  /// of 8 or more of [A-Za-z0-9_-] that holds a digit replaced by `***`.
  static func masked(_ s: String) -> String {
    var t = JoinRedact.text(s)
    for (pattern, template) in [
      (#"[^\s@]+@[^\s@]+"#, "***"),
      (#"([A-Za-z0-9_.-]+\s*[=:]\s*)[^\s]{8,}"#, "$1***"),
      (#"(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{8,})(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]+"#, "***"),
    ] {
      t = t.replacingOccurrences(of: pattern, with: template, options: .regularExpression)
    }
    return t
  }

  /// A key was allowed, or the episode ended (the pointer settled, the thread went, Main restarted): a refusal run in progress is over.
  /// Returns its closing line, if it had repeats.
  public mutating func allowed() -> [Say] { endRun() }

  private mutating func endRun() -> [Say] {
    defer {
      current = nil
      repeats = 0
      ticks = 0
      rowSaid = false
    }
    guard let f = current, repeats > 0 else { return [] }
    return [Say(event: "key_refused_repeats", fields: f.merging(["count": String(repeats)]) { $1 })]
  }
}
