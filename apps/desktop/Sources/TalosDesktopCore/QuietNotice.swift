import Foundation

/// Two one-time questions Claude Code 2.1.346 puts on a thread session's pane (issue 1439), which Talos answers itself the "no change"
/// way, so a new thread starts ready to work instead of stalling until someone types:
///   - `Try the new fullscreen renderer?`  `1. Yes, try it` / `2. Not now`            -> `Not now`
///   - `Auto will now compact near 400k tokens…`  `Apply` / `Keep 1M`                 -> `Keep…`
/// Both are the settings' job first (`WorkerSpec.quietNoticeSettings` carries `tui` and `autoCompactWindow`); this is for the one that shows
/// anyway. It only ever chooses the row that changes nothing, never `Yes` or `Apply`, and only when the screen is a numbered menu read whole
/// (`PaneSelect.genericShape`) whose own words are the question's and which has exactly one such row. The title's `…` is allowed here (the
/// generic reader refuses that mark), and only for these two. The screens in ../Tests/Fixtures/synthetic are written from the report, not
/// captured: a screen that reads differently is simply not answered (it stays a card or a line, as before).
public enum QuietNotice {
  struct Rule: Sendable {
    /// Words the menu's own text has (lower case, whitespace folded).
    let title: String
    /// The one row that changes nothing.
    let keeps: @Sendable (String) -> Bool
    /// A row the menu must also have (the one that does change something), so a menu that only borrows the words is not it.
    let changes: @Sendable (String) -> Bool
  }

  static let rules = [
    Rule(title: "try the new fullscreen renderer", keeps: { $0 == "not now" }, changes: { $0.hasPrefix("yes") }),
    Rule(title: "will now compact near 400k tokens", keeps: { $0 == "keep" || $0.hasPrefix("keep ") }, changes: { $0.hasPrefix("apply") }),
  ]

  private static func fold(_ s: String) -> String { s.split(whereSeparator: \.isWhitespace).joined(separator: " ").lowercased() }

  /// The notice's menu on the pane, or nil. Read like the generic menu, with the ellipsis of the question's own text let through: a `…` in
  /// the text above the options is drawn as `...` for the read (an option row keeps its `…`, which still refuses the menu: a cut label).
  static func read(_ tail: [String]) -> PaneSelect.Screen? {
    let plain = tail.map { PaneSelect.numbered($0) == nil ? $0.replacingOccurrences(of: "\u{2026}", with: "...") : $0 }
    guard plain != tail, let shape = PaneSelect.genericShape(plain) else { return nil }
    let labels = shape.screen.rows.map(\.label)
    // one of the two questions by its own words, answerable or not: one this cannot answer safely (two rows that could be the no-change one,
    // other wording) is still read, so it is OFFERED AS A CARD and nothing is pressed (the generic reader refuses its `…`, which would
    // leave it with no card at all: the symptom of issue 1439)
    guard isOneOfThem(shape.screen), shape.region.allSatisfy(PaneSelect.genericCharacters),
      PaneSelect.genericTakesADigit(shape.region, labels: labels, cursor: shape.screen.cursor),
      !PaneSelect.genericOwnedElsewhere(shape.region, labels: labels)
    else { return nil }
    return shape.screen
  }

  /// Whether the menu's own words are one of the two questions' (answerable or not).
  static func isOneOfThem(_ s: PaneSelect.Screen) -> Bool {
    s.kind == .genericSelect && rules.contains { fold(s.subject).contains($0.title) }
  }

  /// The index in `s.rows` of the row to press, or nil when this is not one of the two questions or has not exactly that one row.
  public static func safeRow(_ s: PaneSelect.Screen) -> Int? {
    guard s.kind == .genericSelect else { return nil }
    let subject = fold(s.subject)
    let labels = s.rows.map { fold($0.label) }
    for rule in rules where subject.contains(rule.title) {
      let keep = labels.indices.filter { rule.keeps(labels[$0]) }
      guard keep.count == 1, labels.contains(where: rule.changes) else { return nil }
      return keep[0]
    }
    return nil
  }
}
