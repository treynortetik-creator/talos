import Foundation
import SwiftTerm
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

private final class NullDelegate: TerminalDelegate {
  func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

/// A keyframe is drawn from the headless terminal's cells. Each test feeds a terminal the way a shell would, draws the keyframe, plays it into
/// a second terminal (the viewer's) and compares what the two show.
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
  /// The rows as text, without trailing blanks (a cleared cell is a space, a never-written one is empty: the same to a viewer).
  static func screen(_ t: Terminal) -> [String] {
    (0..<t.rows).map { r in
      let text = (t.getLine(row: r)?.translateToString(trimRight: true) ?? "").replacingOccurrences(of: "\0", with: " ")
      var line = Substring(text)
      while line.last == " " { line.removeLast() }
      return String(line)
    }
  }
  static func replay(_ bytes: [UInt8], cols: Int = 40, rows: Int = 10) -> Terminal {
    let v = terminal(cols: cols, rows: rows)
    v.feed(buffer: bytes[...])
    return v
  }

  @Test func theScreenTheColorsAndTheCursorComeBack() throws {
    let t = Self.terminal()
    Self.feed(t, "plain\r\n\u{1B}[1;31mbold red\u{1B}[0m and \u{1B}[48;2;10;20;30mtrue bg\u{1B}[0m\r\n\u{1B}[38;5;200mpalette\u{1B}[0m\r\nlast\u{1B}[3;4H")
    let v = Self.replay(try #require(RemoteShellKeyframe.render(t)))
    #expect(Self.screen(v) == Self.screen(t))
    #expect(v.buffer.x == t.buffer.x && v.buffer.y == t.buffer.y, "the cursor is where it was")
    for (col, row) in [(0, 1), (9, 1), (14, 1), (0, 2)] {
      #expect(v.getCharData(col: col, row: row)?.attribute == t.getCharData(col: col, row: row)?.attribute, "the style at \(col),\(row)")
    }
  }

  @Test func itIsNeverBiggerThanTheLimitAndGivesUpHistoryFirst() throws {
    let t = Self.terminal(cols: 200, rows: 50, scrollback: 1000)
    // every cell its own color: the biggest a keyframe can get
    for r in 0..<1100 {
      var line = ""
      for c in 0..<200 { line += "\u{1B}[38;5;\((c + r) % 200 + 16);48;5;\((c * 3 + r) % 200 + 16)m\(Character(UnicodeScalar(UInt8(65 + (c + r) % 26))))" }
      Self.feed(t, line + "\u{1B}[0m\r\n")
    }
    let full = try #require(RemoteShellKeyframe.render(t, maxBytes: Int.max))
    #expect(full.count > 128 * 1024, "the case is big enough to matter: \(full.count)")
    let bytes = try #require(RemoteShellKeyframe.render(t))
    #expect(bytes.count <= 128 * 1024)
    let v = Self.replay(bytes, cols: 200, rows: 50)
    #expect(Self.screen(v) == Self.screen(t), "the screen itself is whole")
    #expect(RemoteShellKeyframe.render(t, maxBytes: 100) == nil, "when not even the screen fits it says so")
  }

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
