import Foundation
import Testing

@testable import TalosDesktopCore

/// The key gate, the tmux sends, the offer's record and the popup's words for the tool permission and the agent's question (pane-prompts rows 8 and 9).
@Suite("PaneSelect key gate and wiring")
struct PaneSelectGateTests {
  static func tool() throws -> [String] { try RealScreens.rows("bash-permission") }
  static func question() throws -> [String] { try RealScreens.rows("askuser-select") }
  static func bound(_ rows: [String]) throws -> PaneSelect.Screen { try #require(PaneSelect.read(rows: rows)) }

  static func intent(_ s: PaneSelect.Screen, tolerant: Bool = false) -> KeyGuard.Intent {
    .pane(KeyGuard.PaneBinding(kind: s.kind, bound: s.bound, freeText: tolerant ? s.freeText : nil))
  }

  @Test func aPaneKeyGoesOnlyToTheExactScreenTheOfferWasMadeFor() throws {
    let s = try Self.bound(try Self.tool())
    #expect(KeyGuard.refusal(try Self.tool(), intent: Self.intent(s)) == nil)
    // the cursor on another row, the countdown, the dot above: the same prompt
    #expect(KeyGuard.refusal(try RealScreens.rows("bash-permission-cursor2"), intent: Self.intent(s)) == nil)
    #expect(KeyGuard.refusal(try RealScreens.rows("bash-permission-6s"), intent: Self.intent(s)) == nil)
    // another command, another prompt kind, a garbled screen, nothing: refused, each with the intent's own reason
    for (name, rows) in [
      ("another command", try RealScreens.rows("bash-permission-other", in: "synthetic")), ("a file permission", try RealScreens.rows("write-permission")),
      ("a question", try Self.question()), ("garbled", try RealScreens.rows("bash-permission-garbled", in: "synthetic")),
      ("the idle box", try RealScreens.rows("empty-input")),
    ] {
      #expect(KeyGuard.refusal(rows, intent: Self.intent(s))?.why == "not_tool_permission", "\(name)")
    }
    #expect(KeyGuard.refusal(nil, intent: Self.intent(s))?.why == "unreadable")
    #expect(KeyGuard.Intent.pane(.init(kind: .agentQuestion, bound: "x")).name == "agent_question")
  }

  @Test func theTypedWordsAndTheEnterAreAllowedOnlyWhereTheOfferKnowsTheFreeTextRowAndTheCursorIsOnIt() throws {
    let q = try Self.bound(try Self.question())
    let typed = try RealScreens.rows("askuser-typed", in: "synthetic")
    #expect(KeyGuard.refusal(typed, intent: Self.intent(q)) != nil, "an exact binding does not know the typed row")
    #expect(KeyGuard.refusal(typed, intent: Self.intent(q, tolerant: true)) == nil)
    #expect(KeyGuard.refusal(try RealScreens.rows("askuser-cursor-on-text", in: "synthetic"), intent: Self.intent(q, tolerant: true)) == nil)
    // the cursor on another row: the row's label is a label again
    #expect(KeyGuard.refusal(try Self.question(), intent: .pane(.init(kind: .agentQuestion, bound: q.bound, freeText: 1))) != nil)
  }

  @Test func onlyOneDigitOneToNineAndOnlyCleanTextCanBeMade() {
    #expect(SelectNumber(0) == nil && SelectNumber(10) == nil && SelectNumber(-1) == nil && SelectNumber(9)?.value == 9)
    #expect(AnswerText("a\nb") == nil && AnswerText(" padded") == nil && AnswerText("") == nil && AnswerText("a\u{202E}b") == nil)
    #expect(AnswerText("plain words")?.text == "plain words")
  }

  /// A command or a question is text an agent writes. One with a control, hidden or direction-changing character (a right-to-left override that makes
  /// `safe` read last) is not read at all: no card, and the line says so. What the reader does let through is still shown with any mark made visible.
  @Test func aCommandWithAHiddenOrDirectionChangingCharacterGetsNoCard() throws {
    for bad in ["echo safe\u{202E}evil", "echo a\u{200B}b", "echo a\u{0007}b", "echo a\u{FEFF}b"] {
      let rows = try Self.tool().map { $0.replacingOccurrences(of: " touch hello.txt && ls -l hello.txt", with: " " + bad) }
      #expect(PaneSelect.read(rows: rows) == nil, "\(bad.unicodeScalars.map(\.value))")
    }
    let ask = try Self.question().map { $0.replacingOccurrences(of: "Which color do you prefer?", with: "Which color\u{202E} do you prefer?") }
    #expect(PaneSelect.read(rows: ask) == nil)
  }
}
