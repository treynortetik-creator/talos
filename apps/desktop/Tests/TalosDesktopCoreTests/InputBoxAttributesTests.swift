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

  /// REAL 2.1.346 capture (issue 1462): the idle suggestion is one dim run after `❯` NBSP, with no reverse cursor cell.
  @Test func theReal2_1_346SuggestionIsNotADraftButTheSameTextAtNormalIntensityIs() throws {
    let rows = try RealScreens.rows("idle-suggestion.ansi", in: "real-2.1.346-suggestion")
    #expect(rows.contains { $0.contains("\u{1B}[2mcheck the end-of-turn hook now") }, "control: the capture has the dim run")
    #expect(PointerTyper.draftPresent(rows: rows.map { InputBoxAttributes.stripEscapes($0) }), "control: the plain text alone reads as a draft")
    #expect(InputBoxAttributes.draftPresent(escapedRows: rows) == false)
    let normal = rows.map { $0.replacingOccurrences(of: "\u{1B}[2m", with: "") }
    #expect(InputBoxAttributes.draftPresent(escapedRows: normal) == true)
  }
}
