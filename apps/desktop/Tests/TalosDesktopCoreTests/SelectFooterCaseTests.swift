import Foundation
import Testing

@testable import TalosDesktopCore

/// Claude Code 2.1.346 draws Select footers in lower case. The tool permission, the agent's question and a question tab are read the same
/// whatever the case of their footer; a footer that is not the last non-blank row still ends nothing.
@Suite("Select footers in lower case")
struct SelectFooterCaseTests {
  /// The rows with the last non-blank row (the footer) lower-cased.
  static func lowered(_ rows: [String]) -> [String] {
    var r = rows
    if let i = r.lastIndex(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) { r[i] = r[i].lowercased() }
    return r
  }

  @Test func aToolPermissionWithALowerCaseFooterIsReadAsBefore() throws {
    let rows = try RealScreens.rows("bash-permission")
    let low = Self.lowered(rows)
    #expect(low != rows, "control: the footer changed")
    let a = try #require(PaneSelect.read(rows: rows))
    let b = try #require(PaneSelect.read(rows: low))
    #expect(b.kind == .toolPermission && b.subject == a.subject && b.rows.map(\.label) == a.rows.map(\.label) && b.allow == a.allow && b.deny == a.deny)
  }

  @Test func aQuestionWithALowerCaseFooterIsReadAsBefore() throws {
    let rows = try RealScreens.rows("askuser-select")
    let low = Self.lowered(rows)
    #expect(low != rows, "control: the footer changed")
    let a = try #require(PaneSelect.read(rows: rows))
    let b = try #require(PaneSelect.read(rows: low))
    #expect(b.kind == .agentQuestion && b.subject == a.subject && b.rows.map(\.label) == a.rows.map(\.label))
  }

  @Test func aQuestionTabWithALowerCaseFooterIsReadAsBefore() throws {
    let rows = try PaneTabsTests.rows("tab1")
    let low = Self.lowered(rows)
    #expect(low != rows, "control: the footer changed")
    guard case .question(let a)? = PaneTabs.read(rows: rows), case .question(let b)? = PaneTabs.read(rows: low) else {
      Issue.record("the lower-case tab is not read as a question")
      return
    }
    #expect(b.screen.subject == a.screen.subject && b.screen.rows.map(\.label) == a.screen.rows.map(\.label))
    #expect(PaneSelect.isMultiQuestion(low), "the multi-question check agrees")
  }
}
