import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// `PaneTabsDriver` against the real 2.1.332 screens (Tests/Fixtures/real-2.1.332-ask-tabs). The pane is a table of those captures and the keys that
/// lead from one to the next, as measured; a key the table has no move for leaves the screen where it is. The gate is the real `KeyGuard`.
@Suite("Question tabs driver")
struct PaneTabsDriverTests {
  final class Pane: @unchecked Sendable {
    private let lock = NSLock()
    var at: String
    var moves: [String: String]
    /// Rows that replace a fixture's own, by name.
    var edits: [String: ([String]) -> [String]] = [:]
    var sent: [String] = []
    /// Every screen a key led to.
    var visited: [String] = []
    var typing: PaneAnswerDriver.Blocked?
    var typingAfter: Int?
    var outcomes: [String: SendOutcome] = [:]
    var now = 0.0
    init(_ at: String, _ moves: [String: String]) {
      self.at = at
      self.moves = moves
    }

    func rows(_ name: String) -> [String]? {
      let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Fixtures/real-2.1.332-ask-tabs")
      guard let text = try? String(contentsOf: dir.appendingPathComponent(name + ".txt"), encoding: .utf8) else { return nil }
      let rows = TmuxCommands.parseCapture(text)
      return edits[name]?(rows) ?? rows
    }
    func read() -> [String]? { lock.withLock { rows(at) } }

    func key(_ step: PaneAnswerDriver.Step, _ intent: KeyGuard.Intent) -> SendOutcome {
      lock.withLock {
        guard KeyGuard.refusal(rows(at), intent: intent) == nil else { return .refused }
        let name: String
        switch step {
        case .number(let n): name = "\(n.value)"
        case .text(let t): name = "TEXT:\(t.text)"
        case .enter: name = "ENTER"
        case .arrow(let a): name = a.rawValue.uppercased()
        case .escape, .backspaces: name = "NEVER"
        }
        let outcome = outcomes[name] ?? .sent
        if outcome == .sent || outcome == .unknown {
          sent.append(name)
          if let next = moves[at + " " + name] {
            at = next
            visited.append(next)
          }
          if let n = typingAfter, sent.count >= n { typing = .typing }
        }
        return outcome
      }
    }
  }

  /// The arrows, as walked in the capture: right to the review tab, left back.
  static let arrows = [
    "tab1 RIGHT": "tab2", "tab2 RIGHT": "tab3", "tab3 RIGHT": "review-unanswered",
    "review-unanswered LEFT": "tab3", "tab3 LEFT": "tab2", "tab2 LEFT": "tab1",
  ]
  /// The answers of the capture: `Blue`, free text on the second, `Round`, then submit.
  static let answering = [
    "tab1 2": "tab2-after-pick1", "tab2-after-pick1 4": "tab2-field-focused", "tab2-field-focused TEXT:extra large please": "tab2-typed",
    "tab2-typed ENTER": "tab3-after-typed", "tab3-after-typed 1": "review-answered", "review-answered 1": "after-submit",
  ]
  static let given = [TabAnswer(choice: 1), TabAnswer(choice: 3, text: "extra large please"), TabAnswer(choice: 0)]
  static let keys = ["2", "4", "TEXT:extra large please", "ENTER", "1", "1"]

  func driver(_ p: Pane) -> PaneTabsDriver {
    var d = PaneTabsDriver(read: { p.read() }, typing: { p.typing }, send: { p.key($0, $1) }, awake: { p.now })
    d.pause = { p.now += 0.25 }
    d.echoWait = 2
    return d
  }

  func tabs() throws -> [PaneTabs.Question] { try #require(driver(Pane("tab1", Self.arrows)).survey()) }

  // MARK: reading every tab

  /// A fresh ask's walk: `←` does nothing on the first tab, two tabs right, two back. `←` on `tab1` has no move in the table, as measured.
  static let walk = ["LEFT", "RIGHT", "RIGHT", "LEFT", "LEFT"]

  @Test func theSurveyReadsEveryTabWithArrowsOnlyAndLeavesTheFirstShowing() throws {
    let p = Pane("tab1", Self.arrows)
    let found = try #require(driver(p).survey())
    #expect(found.map(\.screen.subject) == ["Which color do you prefer?", "Which size do you want?", "Which shape should it be?"])
    #expect(p.sent == Self.walk && p.at == "tab1")
    let asked = PaneTabs.asked(found)
    #expect(asked.map(\.header) == ["Color", "Size", "Shape"] && asked[1].options == ["Small", "Medium", "Large", "Other\u{2026}"] && asked[1].free_text == 3)
  }

  @Test func theSurveyWorksFromWhicheverTabIsShowing() throws {
    let p = Pane("tab2", Self.arrows)
    #expect(try #require(driver(p).survey()).map(\.screen.subject).first == "Which color do you prefer?")
    #expect(p.sent == ["LEFT", "LEFT", "RIGHT", "RIGHT", "LEFT", "LEFT"] && p.at == "tab1")
  }

  @Test func theSurveySendsNothingOnAStartedAskATextFieldOrWhileSomeoneTypes() {
    for start in ["tab2-after-pick1", "tab2-field-focused", "review-unanswered", "multiselect", "after-submit"] {
      let p = Pane(start, Self.arrows)
      #expect(driver(p).survey() == nil && p.sent.isEmpty, "\(start)")
    }
    let p = Pane("tab1", Self.arrows)
    p.typing = .typing
    #expect(driver(p).survey() == nil && p.sent.isEmpty)
  }

  @Test func theSurveyStopsAtAKeyThatShowsNothingNewOrATabItCannotRead() {
    // no arrow does anything
    var p = Pane("tab1", [:])
    #expect(driver(p).walk() == .leftAtMac(back: true) && p.sent == ["LEFT", "RIGHT"] && p.at == "tab1")
    // the second tab is a checkbox question: nothing there can be read, so no key can safely go back
    p = Pane("tab1", ["tab1 RIGHT": "multiselect"])
    #expect(driver(p).walk() == .leftAtMac(back: false) && p.sent == ["LEFT", "RIGHT"])
    // a half-drawn second tab, the same
    p = Pane("tab1", Self.arrows)
    p.edits["tab2"] = { Array($0.dropLast(3)) }
    #expect(driver(p).walk() == .leftAtMac(back: false) && p.sent == ["LEFT", "RIGHT"])
    // someone starts typing part way: not one more key, the way back included
    p = Pane("tab1", Self.arrows)
    p.typingAfter = 2
    #expect(driver(p).walk() == .leftAtMac(back: false) && p.sent == ["LEFT", "RIGHT"] && p.at == "tab2")
  }

  @Test func aTerminalAttachingDuringTheSurveyStopsEveryLaterArrow() {
    let p = Pane("tab1", Self.arrows)
    var d = driver(p)
    d.mayWalk = { p.sent.count < 2 }
    #expect(d.walk() == .leftAtMac(back: false) && p.sent == ["LEFT", "RIGHT"])
    let none = Pane("tab1", Self.arrows)
    var e = driver(none)
    e.mayWalk = { false }
    #expect(e.survey() == nil && none.sent.isEmpty)
  }

  // MARK: the walk never goes near Submit, and never leaves the pane somewhere else

  @Test func theSurveyNeverStepsOntoTheReviewTab() {
    for start in ["tab1", "tab2", "tab3"] {
      let p = Pane(start, Self.arrows)
      #expect(driver(p).survey() != nil && !p.visited.contains { $0.hasPrefix("review") } && p.at == "tab1", "\(start): \(p.sent) \(p.visited)")
    }
  }

  @Test func aSurveyThatStopsPartWayGoesBackToTheTabItStartedOn() {
    // the third tab asks the second one's question again: no card, and the pane is put back
    for start in ["tab1", "tab2"] {
      let p = Pane(start, Self.arrows)
      p.edits["tab3"] = { $0.map { $0.replacingOccurrences(of: "Which shape should it be?", with: "Which size do you want?") } }
      #expect(driver(p).survey() == nil && p.at == start, "\(start): \(p.at) \(p.sent)")
      #expect(!p.visited.contains { $0.hasPrefix("review") }, "\(p.visited)")
    }
  }

  @Test func aPersonStartingToTypeDuringTheSurveyNeverFindsThePaneOnSubmit() {
    for after in 1...5 {
      let p = Pane("tab1", Self.arrows)
      p.typingAfter = after
      _ = driver(p).survey()
      #expect(p.sent.count <= after && !p.at.hasPrefix("review"), "after \(after): \(p.at) \(p.sent)")
    }
  }

  // MARK: the cursor and the text field

  /// The cursor moved to row `number`; `field`: it is the free-text row, whose footer gains the editor hint.
  static func parked(_ number: Int, field: Bool = true) -> ([String]) -> [String] {
    { rows in
      rows.map { row in
        var r = row
        if r.hasPrefix("\u{276F} ") { r = "  " + r.dropFirst(2) }
        if r.hasPrefix("  \(number). ") { r = "\u{276F} " + r.dropFirst(2) }
        return field ? r.replacingOccurrences(of: "to navigate \u{00B7} Esc", with: "to navigate \u{00B7} ctrl+g to edit in VS Code \u{00B7} Esc") : r
      }
    }
  }

  /// Somebody moved down to `Type something.` and walked away; the card still stands. A digit there would be typed into the field.
  @Test func noDigitGoesWhileTheCursorSitsInTheTextField() throws {
    let found = try tabs()
    // before the first key: nothing at all
    var p = Pane("tab1", Self.answering)
    p.edits["tab1"] = Self.parked(3)
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .changed && p.sent.isEmpty, "\(p.sent)")
    // on a later tab: what went before stays, nothing more
    p = Pane("tab1", Self.answering)
    p.edits["tab2-after-pick1"] = Self.parked(4)
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == ["2"], "\(p.sent)")
  }

  @Test func theOwnersWordsGoOnlyIntoAnEmptyField() throws {
    let found = try tabs()
    let p = Pane("tab1", Self.answering)
    p.edits["tab2-field-focused"] = { $0.map { $0.replacingOccurrences(of: "4. Type something.", with: "4. words left there") } }
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == ["2", "4"], "\(p.sent)")
  }

  @Test func noArrowGoesWhileTheCursorSitsInTheTextField() {
    // on the tab it starts on, and on one it only reaches going right
    var p = Pane("tab1", Self.arrows)
    p.edits["tab1"] = Self.parked(3)
    #expect(driver(p).survey() == nil && p.sent.isEmpty)
    p = Pane("tab1", Self.arrows)
    p.edits["tab2"] = Self.parked(4)
    #expect(driver(p).walk() == .leftAtMac(back: false) && p.sent == ["LEFT", "RIGHT"], "\(p.sent)")
  }

  // MARK: answering

  @Test func theAnswerFillsEveryTabAndSubmits() throws {
    let p = Pane("tab1", Self.answering)
    #expect(driver(p).submit(tabs: try tabs(), answers: Self.given) == .delivered)
    #expect(p.sent == Self.keys && p.at == "after-submit")
  }

  /// The screen changes after the driver's own last look and before the key: whatever the key, the gate's read must catch it. One change per key
  /// of an answer, each the sort a person at the Mac makes.
  @Test func aChangeBetweenTheLastLookAndAKeyStopsThatKey() throws {
    let found = try tabs()
    func says(_ from: String, _ to: String) -> ([String]) -> [String] { { $0.map { $0.replacingOccurrences(of: from, with: to) } } }
    let onCancel: ([String]) -> [String] = {
      $0.map { $0.replacingOccurrences(of: "\u{276F} 1. Submit", with: "  1. Submit").replacingOccurrences(of: "  2. Cancel", with: "\u{276F} 2. Cancel") }
    }
    let changes: [(String, ([String]) -> [String])] = [
      ("tab1", Self.parked(2, field: false)),
      ("tab2-after-pick1", Self.parked(2, field: false)),
      ("tab2-field-focused", Self.parked(3, field: false)),
      ("tab2-typed", says("extra large please", "extra large pleaseno")),
      ("tab3-after-typed", Self.parked(2, field: false)),
      ("review-answered", onCancel),
    ]
    for (i, (screen, change)) in changes.enumerated() {
      final class Count: @unchecked Sendable { var keys = 0 }
      let c = Count(), p = Pane("tab1", Self.answering)
      var d = driver(p)
      d.send = { step, intent in
        c.keys += 1
        if c.keys == i + 1 { p.edits[screen] = change }
        return p.key(step, intent)
      }
      let result = d.submit(tabs: found, answers: Self.given)
      #expect(result == (i == 0 ? .changed : .partial) && p.sent == Array(Self.keys.prefix(i)), "key \(i + 1): \(result) \(p.sent)")
    }
  }

  /// The words in the field change while the driver asks whether someone is typing, after it saw the words it was waiting for: the driver's own
  /// last read before Enter sees it, so Enter is never even asked for.
  @Test func theDriverReadsTheFieldAgainRightBeforeEnter() throws {
    final class Seen: @unchecked Sendable { var asked: [String] = [], typingCalls = 0 }
    let found = try tabs(), seen = Seen(), p = Pane("tab1", Self.answering)
    var d = driver(p)
    d.typing = {
      if p.at == "tab2-typed" { p.edits["tab2-typed"] = { $0.map { $0.replacingOccurrences(of: "extra large please", with: "extra large pleaseno") } } }
      return nil
    }
    d.send = { step, intent in
      if case .enter = step { seen.asked.append("ENTER") }
      return p.key(step, intent)
    }
    #expect(d.submit(tabs: found, answers: Self.given) == .partial && seen.asked.isEmpty && p.sent == Array(Self.keys.prefix(3)), "\(p.sent) \(seen.asked)")
  }

  @Test func abadAnswerForAnyTabPressesNothingAtAll() throws {
    let found = try tabs()
    let bad: [[TabAnswer]] = [
      [Self.given[0], Self.given[1]],
      [Self.given[0], Self.given[1], TabAnswer(choice: 3)],
      [Self.given[0], Self.given[1], TabAnswer(choice: 2)],
      [Self.given[0], TabAnswer(choice: 3), Self.given[2]],
      [Self.given[0], Self.given[1], TabAnswer(choice: 0, text: "x")],
      [Self.given[0], TabAnswer(choice: 3, text: "two\nlines"), Self.given[2]],
    ]
    for answers in bad {
      let p = Pane("tab1", Self.answering)
      #expect(driver(p).submit(tabs: found, answers: answers) == .changed && p.sent.isEmpty, "\(answers)")
    }
  }

  /// Words the pane could never show back as typed: a row's own name (as the pane or the review would read it), or more than one row holds. The
  /// field is on the second tab, and still nothing goes to the first.
  @Test func wordsThePaneCannotShowBackPressNothingAtAll() throws {
    let found = try tabs()
    let bad = [
      "Small", "S mall", "Large", "Type something.", "Chat about this", "[ ] extra", "extra \u{2714}", "a \u{2502} b",
      String(repeating: "w", count: 115), String(repeating: "\u{5BBD}", count: 58),
    ]
    for words in bad {
      let p = Pane("tab1", Self.answering)
      let result = driver(p).submit(tabs: found, answers: [Self.given[0], TabAnswer(choice: 3, text: words), Self.given[2]])
      #expect(result == .changed && p.sent.isEmpty, "\(words): \(result) \(p.sent)")
    }
    // what does fit is typed
    for words in ["Smaller", String(repeating: "w", count: 114)] {
      let p = Pane("tab1", Self.answering)
      _ = driver(p).submit(tabs: found, answers: [Self.given[0], TabAnswer(choice: 3, text: words), Self.given[2]])
      #expect(p.sent.starts(with: ["2", "4", "TEXT:" + words]), "\(words): \(p.sent)")
    }
  }

  /// One cleared or half redrawn frame after Submit, then the review again: the answers were not seen to be taken.
  @Test func oneBlankFrameAfterSubmitIsNotAnAnswer() throws {
    let found = try tabs()
    for frame in [[""], ["", "  "], ["redrawing"]] {
      final class Once: @unchecked Sendable { var shown = false }
      let once = Once(), p = Pane("tab1", Self.answering.filter { $0.key != "review-answered 1" })
      var d = driver(p)
      d.read = {
        if p.sent.count == Self.keys.count, !once.shown {
          once.shown = true
          return frame
        }
        return p.read()
      }
      #expect(d.submit(tabs: found, answers: Self.given) == .unknown && once.shown, "\(frame)")
    }
  }

  @Test func ADifferentOrStartedScreenAtTheStartPressesNothing() throws {
    let found = try tabs()
    for start in ["tab2", "tab2-after-pick1", "review-answered", "multiselect", "long-120", "after-submit"] {
      let p = Pane(start, Self.answering)
      #expect(driver(p).submit(tabs: found, answers: Self.given) == .changed && p.sent.isEmpty, "\(start)")
    }
  }

  @Test func aTabThatIsNotTheOneOnTheCardStopsThereAndSubmitsNothing() throws {
    let found = try tabs()
    // the second question reads differently now
    var p = Pane("tab1", Self.answering)
    p.edits["tab2-after-pick1"] = { $0.map { $0.replacingOccurrences(of: "Which size", with: "Which weight") } }
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == ["2"])
    // garbled third tab
    p = Pane("tab1", Self.answering)
    p.edits["tab3-after-typed"] = { Array($0.dropLast(2)) }
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == Array(Self.keys.prefix(4)))
    // the first digit did not move on
    p = Pane("tab1", [:])
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == ["2"])
  }

  @Test func theTypedWordsMustShowExactlyBeforeEnter() throws {
    let found = try tabs()
    for shown in ["extra large pleas", "extra large please!", "Extra large please"] {
      let p = Pane("tab1", Self.answering)
      p.edits["tab2-typed"] = { $0.map { $0.replacingOccurrences(of: "extra large please", with: shown) } }
      #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == Array(Self.keys.prefix(3)), "\(shown)")
    }
  }

  @Test func theReviewMustListExactlyTheAnswersGivenBeforeSubmit() throws {
    let found = try tabs()
    for (from, to) in [("\u{2192} Blue", "\u{2192} Red "), ("\u{2192} Round", "\u{2192} Square"), ("Which shape should it be?", "Which shape?"), ("\u{276F} 1. Submit answers", "  1. Submit answers")] {
      let p = Pane("tab1", Self.answering)
      p.edits["review-answered"] = { $0.map { $0.replacingOccurrences(of: from, with: to) } }
      #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == Array(Self.keys.prefix(5)), "\(from)")
    }
    // the owner's own answers are what is compared: another choice than the one the review shows is not submitted
    var other = Self.given
    other[2] = TabAnswer(choice: 1)
    let p = Pane("tab1", Self.answering.merging(["tab3-after-typed 2": "review-answered"]) { a, _ in a })
    #expect(driver(p).submit(tabs: found, answers: other) == .partial && p.sent.last == "2")
  }

  @Test func someoneTypingPartWayStopsEveryLaterKey() throws {
    let found = try tabs()
    for after in 1...5 {
      let p = Pane("tab1", Self.answering)
      p.typingAfter = after
      #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == Array(Self.keys.prefix(after)), "\(after)")
    }
    let p = Pane("tab1", Self.answering)
    p.typing = .unreadable
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .blocked(.unreadable) && p.sent.isEmpty)
  }

  @Test func aSubmitThatMayHaveLandedIsNeverCalledAnswered() throws {
    let found = try tabs()
    // sent, and the review is still there
    var p = Pane("tab1", Self.answering.filter { $0.key != "review-answered 1" })
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .unknown && p.sent == Self.keys)
    // a tab key that timed out: nothing more is sent
    p = Pane("tab1", Self.answering)
    p.outcomes = ["2": .unknown]
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == ["2"])
    // the first key refused: nothing was touched
    p = Pane("tab1", Self.answering)
    p.outcomes = ["2": .failed]
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .changed && p.sent.isEmpty)
  }
}
