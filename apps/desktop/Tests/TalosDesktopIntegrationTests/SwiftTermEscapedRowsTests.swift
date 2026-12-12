import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// The no-tmux host keeps each cell's attributes, so its coloured read gives the same answer for Claude's grey suggested prompt as
/// tmux's `capture-pane -e` (review R1-8, issue 1462). No process and no window: a terminal fed the real 2.1.346 bytes.
@Suite("Direct host: coloured rows")
struct SwiftTermEscapedRowsTests {
  private func host(_ screen: String) -> SwiftTermPtyHost {
    let h = SwiftTermPtyHost(cols: 200, rows: 12)
    h.showForTests(Array(screen.replacingOccurrences(of: "\n", with: "\r\n").utf8))
    return h
  }

  @Test func theRealSuggestionIsNoDraftAndTheSameTextAtNormalIntensityIsOne() throws {
    let real = host(try SuggestionScreen.escaped())
    let rows = try #require(real.visibleRowsEscaped(), "the direct host can read its colours")
    #expect(PointerTyper.draftPresent(rows: try #require(real.visibleRows())), "control: the plain text alone reads as a draft")
    #expect(InputBoxAttributes.draftPresent(escapedRows: rows) == false)
    let typed = try #require(host(try SuggestionScreen.draft()).visibleRowsEscaped())
    #expect(InputBoxAttributes.draftPresent(escapedRows: typed) == true)
  }

  @Test func theColouredRowsHaveTheSameTextAsThePlainOnes() throws {
    let h = host(try SuggestionScreen.escaped())
    let plain = try #require(h.visibleRows())
    let coloured = try #require(h.visibleRowsEscaped()).map { InputBoxAttributes.stripEscapes($0) }
    #expect(coloured == plain)
  }
}
