import Foundation
import Testing

@testable import TalosDesktopCore

/// Issue 1439: two one-time Claude Code questions that stall a thread's pane. Talos answers each the "no change" way itself (`Not now` for the
/// renderer, `Keep` for the compact size) and never the row that changes something. SYNTHETIC screens (../synthetic, README).
@Suite("Quiet notices")
struct QuietNoticeTests {
  static func screen(_ name: String, swap: [(String, String)] = []) throws -> [String] {
    var rows = try RealScreens.rows(name, in: "synthetic")
    for (old, new) in swap {
      #expect(rows.contains { $0.contains(old) }, "not in the screen: \(old)")
      rows = rows.map { $0.replacingOccurrences(of: old, with: new) }
    }
    return rows
  }

  @Test func theRendererQuestionIsAnsweredNotNow() throws {
    let s = try #require(PaneSelect.read(rows: try Self.screen("renderer-offer")))
    let row = try #require(QuietNotice.safeRow(s))
    #expect(s.rows[row].label == "Not now" && s.rows[row].number == 2)
  }

  /// The screen the tester's Claude Code 2.1.346 drew (renderer-offer-346): bullets under the title, a frame rule above, and the footer in lower
  /// case. Read by its words, not by the case of its footer; and only the row that changes nothing is chosen, never `Yes, try it`.
  @Test func theRendererQuestionWithALowerCaseFooterIsReadAndAnsweredNotNow() throws {
    let s = try #require(PaneSelect.read(rows: try Self.screen("renderer-offer-346")))
    #expect(s.rows.map(\.label) == ["Yes, try it", "Not now"])
    let row = try #require(QuietNotice.safeRow(s))
    #expect(s.rows[row].label == "Not now" && s.rows[row].number == 2)
    // the same words with a Yes row only, or a second "Not now" row: nothing is chosen (it stays a card)
    let two = try Self.screen("renderer-offer-346", swap: [("Yes, try it", "Not now")])
    if let t = PaneSelect.read(rows: two) { #expect(QuietNotice.safeRow(t) == nil) }
  }

  /// The tester's own VM (Tests/Fixtures/real-2.1.346-main): Main's pane with the renderer offer under a long screen of earlier output. The log
  /// said `stall:an unknown question` and nothing was pressed; now it is read, and only `Not now` is the row to press.
  @Test func theRealRendererOfferOnMainsPaneIsReadAndNotNowIsTheRow() throws {
    let rows = try RealScreens.rows("main-fullscreen-notice-pane", in: "real-2.1.346-main")
    let s = try #require(PaneSelect.read(rows: rows))
    #expect(s.rows.map(\.label) == ["Yes, try it", "Not now"])
    let row = try #require(QuietNotice.safeRow(s))
    #expect(s.rows[row].label == "Not now" && s.rows[row].number == 2)
  }

  @Test func theCompactQuestionIsAnsweredKeepEvenThoughItsTitleEndsInAnEllipsis() throws {
    let s = try #require(PaneSelect.read(rows: try Self.screen("autocompact-offer")))
    let row = try #require(QuietNotice.safeRow(s))
    #expect(s.rows[row].label == "Keep 1M" && s.rows[row].number == 2)
  }

  @Test func theThreeRowCompactQuestionKeepsToo() throws {
    let rows = try Self.screen("autocompact-offer", swap: [("  2. Keep 1M", "  2. Apply (all models)\n  3. Keep")])
      .flatMap { $0.components(separatedBy: "\n") }
    let s = try #require(PaneSelect.read(rows: rows))
    let row = try #require(QuietNotice.safeRow(s))
    #expect(s.rows[row].label == "Keep")
  }

  @Test func neverTheRowThatChangesSomething() throws {
    // the cursor on "Yes, try it" or on "Apply" changes nothing about which row is chosen
    for name in ["renderer-offer", "autocompact-offer"] {
      let s = try #require(PaneSelect.read(rows: try Self.screen(name)))
      let row = try #require(QuietNotice.safeRow(s))
      let l = s.rows[row].label.lowercased()
      #expect(!l.hasPrefix("yes") && !l.hasPrefix("apply"), "\(l)")
    }
  }

  @Test func aQuestionWithNoNoChangeRowOrAnExtraOneIsNotAnsweredButStillRead() throws {
    // no "Not now" row: nothing is pressed
    let noRow = try Self.screen("renderer-offer", swap: [("2. Not now", "2. Maybe tomorrow")])
    let a = try #require(PaneSelect.read(rows: noRow), "no card at all would be the original symptom")
    #expect(QuietNotice.safeRow(a) == nil)
    // two rows that could be the no-change one: ambiguous. Its title ends in an ellipsis, which the generic menu refuses: it is still a card
    let two = try Self.screen("autocompact-offer", swap: [("  2. Keep 1M", "  2. Keep 1M\n  3. Keep 400k")]).flatMap { $0.components(separatedBy: "\n") }
    let b = try #require(PaneSelect.read(rows: two), "no card at all would be the original symptom")
    #expect(QuietNotice.safeRow(b) == nil && b.rows.map(\.label) == ["Apply", "Keep 1M", "Keep 400k"])
    // other wording on the rows
    let worded = try Self.screen("autocompact-offer", swap: [("1. Apply", "1. Compact earlier"), ("2. Keep 1M", "2. Stay as it is")])
    let c = try #require(PaneSelect.read(rows: worded))
    #expect(QuietNotice.safeRow(c) == nil)
  }

  @Test func theSameWordsInAnotherMenuAreNotThese() throws {
    // a menu of the agent's that offers "Not now" under another question
    let other = try PaneGenericTests.menu("Export conversation", "Delete the build folder?")
      .map { $0.replacingOccurrences(of: "Save to file", with: "Not now") }
    let s = try #require(PaneSelect.read(rows: other))
    #expect(QuietNotice.safeRow(s) == nil)
  }
}
