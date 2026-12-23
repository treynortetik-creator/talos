import Foundation
import Testing
@testable import TalosDesktopCore

/// Is there a draft in Claude's input box? The plain text of a placeholder (`❯` NBSP `Try "…"`) and of a draft is the same, so the
/// colours decide (`InputBoxAttributes`): dim text and the one reverse-video cursor cell are a placeholder, anything at normal
/// intensity is a draft. The four `input-e-*` captures are REAL (`capture-pane -e`); the rest are SYNTHETIC rows.
@Suite("Input box draft by attributes")
struct InputBoxAttributesTests {
  @Test(arguments: [
    ("input-e-idle-placeholder", false), ("input-e-real-draft", true), ("input-e-draft-looks-like-placeholder", true),
    ("input-e-cleared", false),
  ])
  func theRealCapturesSayWhetherThereIsADraft(name: String, draft: Bool) throws {
    #expect(InputBoxAttributes.draftPresent(escapedRows: try RealScreens.rows(name)) == draft, "\(name)")
  }

  /// The plain text is the same for the placeholder and the draft that reads like it: that is why the plain check cannot decide.
  @Test func theRealPlainTextOfThePlaceholderAndOfADraftLikeItAreTheSame() throws {
    func plainInput(_ name: String) throws -> String {
      let rows = try RealScreens.rows(name).map { InputBoxAttributes.stripEscapes($0) }
      return try #require(rows.first { $0.hasPrefix("\u{276F}\u{00A0}") }).trimmingCharacters(in: .whitespaces)
    }
    #expect(try plainInput("input-e-draft-looks-like-placeholder") == "\u{276F}\u{00A0}Try \"fix lint errors\"")
    #expect(PointerTyper.draftPresent(rows: try RealScreens.rows("input-e-idle-placeholder").map { InputBoxAttributes.stripEscapes($0) }))
  }

  @Test(arguments: ["empty-input", "turn-done", "after-esc"])
  func thePlainCapturesWithAnEmptyBoxAreNotDrafts(name: String) throws {
    #expect(!PointerTyper.draftPresent(rows: try RealScreens.rows(name)))
    #expect(InputBoxAttributes.draftPresent(escapedRows: try RealScreens.rows(name)) == false, "no colours: only the text counts")
  }

  @Test func thePlainDraftCaptureIsStillADraft() throws {
    #expect(PointerTyper.draftPresent(rows: try RealScreens.rows("draft-input")))
    #expect(InputBoxAttributes.draftPresent(escapedRows: try RealScreens.rows("draft-input")) == true)
  }

  /// REAL 2.1.346 capture (issue 1462): the idle suggestion is one dim run after `❯` NBSP, with no reverse cursor cell.
  @Test func theReal2_1_346SuggestionIsNotADraftButTheSameTextAtNormalIntensityIs() throws {
    let rows = try RealScreens.rows("idle-suggestion.ansi", in: "real-2.1.346-suggestion")
    #expect(rows.contains { $0.contains("\u{1B}[2mcheck the end-of-turn hook now") }, "control: the capture has the dim run")
    #expect(PointerTyper.draftPresent(rows: rows.map { InputBoxAttributes.stripEscapes($0) }), "control: the plain text alone reads as a draft")
    #expect(InputBoxAttributes.draftPresent(escapedRows: rows) == false)
    let normal = rows.map { $0.replacingOccurrences(of: "\u{1B}[2m", with: "") }
    #expect(InputBoxAttributes.draftPresent(escapedRows: normal) == true)
  }

  // SYNTHETIC rows from here: the state is tracked across the whole row, code by code, left to right.
  private let rule = String(repeating: "\u{2500}", count: 40)
  private func box(_ input: String) -> [String] { ["output", rule, input, rule, "  ? for shortcuts"] }
  private let esc = "\u{1B}["

}
