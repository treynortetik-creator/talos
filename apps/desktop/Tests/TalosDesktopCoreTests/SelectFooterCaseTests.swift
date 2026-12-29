import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Select footers in lower case")
struct SelectFooterCaseTests {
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
}
