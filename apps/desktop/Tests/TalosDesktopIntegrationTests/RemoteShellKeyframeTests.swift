import Foundation
import SwiftTerm
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

private final class NullDelegate: TerminalDelegate {
  func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

@Suite("Remote shell keyframe")
struct RemoteShellKeyframeTests {
  static func terminal(cols: Int = 40, rows: Int = 10, scrollback: Int = 1000) -> Terminal {
    var o = TerminalOptions.default
    o.cols = cols
    o.rows = rows
    o.scrollback = scrollback
    return Terminal(delegate: NullDelegate(), options: o)
  }
  static func feed(_ t: Terminal, _ s: String) { t.feed(buffer: Array(s.utf8)[...]) }

  @Test func aKeyframeCarriesNoEscapeSequenceTheShellPrintedAndNoControlCharacterInATextCell() throws {
    let t = Self.terminal()
    // a title, a clipboard set, a cursor move, a link: all consumed by the terminal, none stored in a cell
    Self.feed(t, "a\u{1B}]0;title\u{07}b\u{1B}]52;c;c2VjcmV0\u{07}c\u{1B}]8;;http://x.example\u{07}d\u{1B}]8;;\u{07}e\r\u{07}f\u{08}g")
    let text = String(decoding: try #require(RemoteShellKeyframe.render(t)), as: UTF8.self)
    #expect(!text.contains("title") && !text.contains("c2VjcmV0") && !text.contains("52;") && !text.contains("x.example"))
    #expect(!text.unicodeScalars.contains { $0 == "\u{07}" || $0 == "\u{9B}" }, "no bell, no 8-bit CSI")
    // every escape in it is one the keyframe wrote: CSI sequences that start with a digit, `?`, `[` or are `H`
    let esc = text.components(separatedBy: "\u{1B}").dropFirst()
    #expect(esc.allSatisfy { $0.hasPrefix("[") }, "only CSI sequences")
  }
}
