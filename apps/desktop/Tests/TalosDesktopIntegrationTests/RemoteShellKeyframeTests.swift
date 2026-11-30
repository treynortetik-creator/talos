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

  @Test func blankRowsAndTheBlankEndsOfRowsAreNotWritten() throws {
    let t = Self.terminal(cols: 200, rows: 50)
    let empty = try #require(RemoteShellKeyframe.render(t))
    #expect(empty.count < 400, "a screen nothing was written to is a few escape sequences, not 10,000 spaces: \(empty.count)")
    Self.feed(t, "hi\u{1B}[1;31m red \u{1B}[0m")
    let text = String(decoding: try #require(RemoteShellKeyframe.render(t)), as: UTF8.self)
    #expect(text.contains("hi\u{1B}[0;1;31m red \u{1B}[0m"), "styled text carries its style and is reset after it: \(text.debugDescription)")
    #expect(!text.contains("  \r\n"), "no row ends in the blanks of unwritten cells")
  }

  @Test func historyAboveTheScreenComesBackUpToAThousandLines() throws {
    let t = Self.terminal(scrollback: 5000)
    for i in 0..<1500 { Self.feed(t, "line \(i)\r\n") }
    let bytes = try #require(RemoteShellKeyframe.render(t))
    #expect(bytes.count <= 128 * 1024)
    let v = Self.terminal(cols: 40, rows: 10, scrollback: 5000)
    v.feed(buffer: bytes[...])
    #expect(Self.screen(v) == Self.screen(t), "the screen is the same")
    func trimmed(_ s: String) -> String { var x = Substring(s); while x.last == " " { x.removeLast() }; return String(x) }
    let history = v.contentSnapshot(region: .history(maximumScrollbackRows: 5000)).rows.map { trimmed($0.text) }.filter { !$0.isEmpty }
    #expect(history.count == 1009, "a thousand lines of history (491 to 1490) and the nine lines on the screen (1491 to 1499): \(history.count)")
    #expect(history.contains("line 1499") && !history.contains("line 100"), "the newest lines, not the oldest: first \(history.first ?? "-") last \(history.last ?? "-") count \(history.count)")
    #expect(!String(decoding: bytes, as: UTF8.self).contains("line 0\r"))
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

  @Test func aFullScreenProgramsScreenComesBackOverTheShellsOwn() throws {
    let t = Self.terminal()
    Self.feed(t, "shell line\r\n$ vim\r\n\u{1B}[?1049h\u{1B}[2J\u{1B}[Hin the editor\u{1B}[5;5Hat 5,5")
    #expect(t.isCurrentBufferAlternate)
    let bytes = try #require(RemoteShellKeyframe.render(t))
    let v = Self.replay(bytes)
    #expect(v.isCurrentBufferAlternate)
    #expect(Self.screen(v) == Self.screen(t), "the editor's screen: \(Self.screen(v)) against \(Self.screen(t)); keyframe \(String(decoding: bytes, as: UTF8.self).debugDescription)")
    // leaving it shows the shell's own screen again
    Self.feed(t, "\u{1B}[?1049l")
    Self.feed(v, "\u{1B}[?1049l")
    #expect(!v.isCurrentBufferAlternate && Self.screen(v) == Self.screen(t) && Self.screen(v).contains("$ vim"))
  }

  @Test func theModesTheShellTurnedOnAreTurnedOnAgain() throws {
    let t = Self.terminal()
    Self.feed(t, "\u{1B}[?2004h\u{1B}[?1h")
    let v = Self.replay(try #require(RemoteShellKeyframe.render(t)))
    let s = v.inputStateSnapshot()
    #expect(s.bracketedPasteMode && s.applicationCursor)
    let plain = Self.replay(try #require(RemoteShellKeyframe.render(Self.terminal()))).inputStateSnapshot()
    #expect(!plain.bracketedPasteMode && !plain.applicationCursor)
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
