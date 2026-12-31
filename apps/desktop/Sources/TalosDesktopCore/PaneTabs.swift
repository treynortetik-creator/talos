import Foundation

/// The agent's several questions at once (AskUserQuestion with 2 to 4 questions), which Claude Code draws as tabs: a header row
/// `←  ☐ Color  ☐ Size  ✔ Submit  →`, one question on screen at a time, and a last tab that reviews the answers (`1. Submit answers`, `2. Cancel`).
/// Read from real 2.1.332 captures (Tests/Fixtures/real-2.1.332-ask-tabs). As exact as `PaneSelect`: a page it cannot read whole is nil, so no card
/// and no key. Not read at all: a checkbox question (`[ ]` rows: a digit only ticks), a tab name cut with `…`, a header over two rows, and a tab that
/// is already answered (its chosen row ends in `✔`).
///
/// The tab on screen is marked by colour only, so a page is told apart by its QUESTION and rows, never by a position in the header.
public enum PaneTabs {
  /// The footer under a question tab, with the cursor on a row and with the free-text field focused. The review tab has no footer.
  static let footers = [
    "Enter to select \u{00B7} Tab/Arrow keys to navigate \u{00B7} Esc to cancel",
    "Enter to select \u{00B7} Tab/Arrow keys to navigate \u{00B7} ctrl+g to edit in VS Code \u{00B7} Esc to cancel",
  ]
  public static let maxTabs = 4
  static let reviewTitle = "Review your answers"
  static let unansweredLine = "\u{26A0} Some questions are unanswered"
  static let submitRow = "Submit answers"
  static let cancelRow = "Cancel"
  private static let open: Character = "\u{2610}", done: Character = "\u{2612}"

  public struct Header: Equatable, Sendable {
    public var labels: [String]
    /// `☒` per tab.
    public var answered: [Bool]
  }

  public struct Question: Equatable, Sendable {
    public var header: Header
    /// The tab's question and rows, read like a one-question screen (kind `agentQuestion`).
    public var screen: PaneSelect.Screen
    /// How many columns the pane drew it in (its frame rule).
    public var width: Int
    /// Which question this is, whatever is answered and wherever the cursor is: the tab names, the question and the rows.
    public var identity: String { (header.labels + [screen.bound]).joined(separator: "\u{1E}") }
  }

  public struct Review: Equatable, Sendable {
    public var header: Header
    /// The listed questions and answers with every space and wrap mark taken out (`listing`).
    public var listed: String
    public var unanswered: Bool
    /// 0: on `Submit answers`; 1: on `Cancel`.
    public var cursor: Int
  }

  public enum Page: Equatable, Sendable {
    case question(Question)
    case review(Review)

    public var header: Header {
      switch self {
      case .question(let q): return q.header
      case .review(let r): return r.header
      }
    }
  }

  /// What an offer of these tabs is tied to: every tab's question and rows.
  public static func bound(_ tabs: [Question]) -> String { tabs.map(\.identity).joined(separator: "\u{1D}") }

  /// The tabs, left to right, as a card shows them.
  public static func asked(_ tabs: [Question]) -> [AskedTab] {
    tabs.enumerated().map { i, q in
      AskedTab(
        header: q.header.labels[i], question: q.screen.subject, options: PaneSelect.offered(q.screen), free_text: PaneSelect.freeTextOption(q.screen),
        text_max: q.screen.freeText == nil ? nil : textMax(width: q.width))
    }
  }

  /// The cursor sits on a question tab's free-text row: a digit there is typed into the field and the arrows edit its text, so neither picks or moves.
  public static func inTextField(_ q: Question) -> Bool { q.screen.cursor == q.screen.freeText }

  /// The focused free-text field holds exactly `text`; nil: nothing, so its row still reads as the placeholder.
  public static func fieldHolds(_ q: Question, _ text: String?) -> Bool {
    q.screen.typed.map { ExactText.equal($0, text ?? PaneSelect.freeTextLabel) } ?? false
  }

  /// The row the page's cursor is on: a question's row, or the review's `Submit answers` (0) or `Cancel` (1).
  public static func cursor(_ page: Page) -> Int {
    switch page {
    case .question(let q): return q.screen.cursor
    case .review(let r): return r.cursor
    }
  }

  /// Which page a key is meant for, and which tabs are answered. The cursor and the field's words travel beside it (`KeyGuard.TabsBinding`).
  public static func signature(_ page: Page) -> String {
    let marks = page.header.answered.map { $0 ? "1" : "0" }.joined()
    switch page {
    case .question(let q): return ["q", marks, q.identity].joined(separator: "\u{1E}")
    case .review(let r): return (["r", marks, r.unanswered ? "open" : "all", r.listed] + r.header.labels).joined(separator: "\u{1E}")
    }
  }

  /// What the review tab lists for these answers, in the form `Review.listed` takes: compared without spaces, so a wrapped row reads the same.
  public static func listing(questions: [String], answers: [String]) -> String {
    squash(zip(questions, answers).map { "\u{25CF}\($0)\u{2192}\($1)" }.joined())
  }

  private static func squash(_ s: String) -> String { String(s.unicodeScalars.filter { !CharacterSet.whitespacesAndNewlines.contains($0) && $0 != "\u{2502}" }.map(Character.init)) }

  /// The widest the owner's words may be in a pane `width` columns wide: they share a row with the cursor mark and the number (`\u{276F} 4. `, 5
  /// columns) and the cursor after them. The same count as `textWidth`, and as the card's (`dialogTextWidth` in the protocol).
  public static func textMax(width: Int) -> Int { min(PaneSelect.maxAnswer, max(1, width - 6)) }

  /// Columns, counted generously: everything from U+1100 up (where the wide letters and the emoji are) as two.
  public static func textWidth(_ s: String) -> Int { s.unicodeScalars.reduce(0) { $0 + ($1.value >= 0x1100 ? 2 : 1) } }

  /// Whether the field of this tab, in a pane `width` columns wide, can show `text` back so the Mac knows it for the owner's words: it fits one
  /// row, it is no row's own name (spaces aside, as the review compares), and it has none of the marks the reader refuses a row for. Asked before
  /// the first key of an answer: words found wanting on a later tab would leave the earlier ones filled in.
  public static func takes(_ q: Question, text: String, width: Int) -> Bool {
    textWidth(text) <= textMax(width: width) && !q.screen.rows.contains { squash($0.label) == squash(text) }
      && !text.hasPrefix("[") && !text.hasSuffix("\u{2714}") && !text.contains("\u{2502}")
  }

  /// The page on the pane, or nil. `freeTextAt`: the row index of the tab's free-text row, when the caller knows it (typed words replace its label).
  public static func read(rows all: [String], freeTextAt: Int? = nil) -> Page? {
    pages.answer(all, region: freeTextAt ?? -1) { page(on: all, freeTextAt: freeTextAt) }
  }
  private static let pages = ScreenMemo<Page?>()

  private static func page(on all: [String], freeTextAt: Int?) -> Page? {
    var t = PromptDetector.maskQueueCounter(all.map { $0.replacingOccurrences(of: "\r", with: "") })
    while let l = t.last, l.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { t.removeLast() }
    guard let last = t.last.map(DialogMatcher.clean) else { return nil }
    if DialogMatcher.liveDialog(t) != .none || DialogMatcher.takesNoKeys(t) { return nil }
    if DialogMatcher.footer(last, in: footers) { return readQuestion(t, freeTextAt: freeTextAt).map(Page.question) }
    return readReview(t).map(Page.review)
  }

  /// `←  ☐ Color  ☒ Size  ✔ Submit  →`: two to four tabs and the Submit tab, every name whole.
  public static func header(_ row: String) -> Header? {
    var s = Substring(row.trimmingCharacters(in: .whitespaces))
    guard s.hasPrefix("\u{2190}  "), s.hasSuffix("  \u{2192}"), s.count > 6 else { return nil }
    s = s.dropFirst(3).dropLast(3)
    let parts = String(s).components(separatedBy: "  ")
    guard parts.count >= 3, parts.count <= maxTabs + 1, parts.last == "\u{2714} Submit" else { return nil }
    var labels: [String] = [], answered: [Bool] = []
    for p in parts.dropLast() {
      guard let box = p.first, box == open || box == done, p.dropFirst().first == " " else { return nil }
      let name = String(p.dropFirst(2))
      guard (1...60).contains(name.count), name == name.trimmingCharacters(in: .whitespaces),
        !name.contains(where: { $0 == "\u{2026}" || $0 == open || $0 == done || $0 == "\u{2714}" })
      else { return nil }
      labels.append(name)
      answered.append(box == done)
    }
    return Header(labels: labels, answered: answered)
  }

  private static func readQuestion(_ t: [String], freeTextAt: Int?) -> Question? {
    guard let p = PaneSelect.questionParts(t, isHeader: { header($0) != nil }), let h = header(p.header) else { return nil }
    // a long question is drawn behind a bar on every row; a bar on only some rows is not that
    var lines = p.lines
    if lines.allSatisfy({ $0.hasPrefix("\u{2502} ") }) { lines = lines.map { String($0.dropFirst(2)).trimmingCharacters(in: .whitespaces) } }
    guard !lines.contains(where: { $0.contains("\u{2502}") || $0.contains("\u{2610}") }), let subject = PaneSelect.exactText(lines.joined(separator: " ")),
      let s = PaneSelect.finish(.agentQuestion, tool: nil, subject: subject, found: p.found, freeTextAt: freeTextAt)
    else { return nil }
    // two to four options, then the free-text row, then `Chat about this`; no checkbox, no picked mark, no side panel
    let rows = s.rows
    // no two rows alike once spaces and wrap bars are gone: that is how the review tab is compared (`listing`)
    guard (4...6).contains(rows.count), rows[rows.count - 1].label == PaneSelect.chatLabel, s.freeText == rows.count - 2,
      Set(rows.map { squash($0.label) }).count == rows.count,
      !rows.contains(where: { $0.label.hasPrefix("[") || $0.label.hasSuffix("\u{2714}") || $0.label.contains("\u{2502}") })
    else { return nil }
    guard let rule = t.first(where: DialogMatcher.isFrameRule) else { return nil }
    return Question(header: h, screen: s, width: rule.trimmingCharacters(in: .whitespaces).count)
  }

  private static func readReview(_ t: [String]) -> Review? {
    guard t.count >= 6, let submit = PaneSelect.numbered(t[t.count - 2]), let cancel = PaneSelect.numbered(t[t.count - 1]),
      submit.n == 1, submit.label == submitRow, cancel.n == 2, cancel.label == cancelRow, submit.cursor != cancel.cursor
    else { return nil }
    let rules = t.indices.filter { DialogMatcher.isFrameRule(t[$0]) }
    guard rules.count == 1, let top = rules.first, top + 2 < t.count - 2, let h = header(t[top + 1]) else { return nil }
    guard t[top...].filter({ DialogMatcher.clean($0).first == DialogMatcher.Strings.pointer }).count == 1 else { return nil }
    var body = t[(top + 2)..<(t.count - 2)].map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    guard body.first == reviewTitle else { return nil }
    body.removeFirst()
    let unanswered = body.first == unansweredLine
    if unanswered { body.removeFirst() }
    return Review(header: h, listed: squash(body.joined()), unanswered: unanswered, cursor: submit.cursor ? 0 : 1)
  }
}
