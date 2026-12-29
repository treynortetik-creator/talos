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

  /// A fresh ask's walk: `←` does nothing on the first tab, two tabs right, two back. `←` on `tab1` has no move in the table, as measured.
  static let walk = ["LEFT", "RIGHT", "RIGHT", "LEFT", "LEFT"]

  @Test func theSurveySendsNothingOnAStartedAskATextFieldOrWhileSomeoneTypes() {
    for start in ["tab2-after-pick1", "tab2-field-focused", "review-unanswered", "multiselect", "after-submit"] {
      let p = Pane(start, Self.arrows)
      #expect(driver(p).survey() == nil && p.sent.isEmpty, "\(start)")
    }
    let p = Pane("tab1", Self.arrows)
    p.typing = .typing
    #expect(driver(p).survey() == nil && p.sent.isEmpty)
  }

  @Test func theOwnersWordsGoOnlyIntoAnEmptyField() throws {
    let found = try tabs()
    let p = Pane("tab1", Self.answering)
    p.edits["tab2-field-focused"] = { $0.map { $0.replacingOccurrences(of: "4. Type something.", with: "4. words left there") } }
    #expect(driver(p).submit(tabs: found, answers: Self.given) == .partial && p.sent == ["2", "4"], "\(p.sent)")
  }

  @Test func theAnswerFillsEveryTabAndSubmits() throws {
    let p = Pane("tab1", Self.answering)
    #expect(driver(p).submit(tabs: try tabs(), answers: Self.given) == .delivered)
    #expect(p.sent == Self.keys && p.at == "after-submit")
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
}
