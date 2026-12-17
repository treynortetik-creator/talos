import Foundation
import Testing
@testable import TalosDesktopCore

/// The quoting of a Nyx helper line and the reading of it back, against the table apps/bridge/test/nyx-entry-words.test.ts is checked against too
/// (Fixtures/nyx-entry-words.json), so the two sides write and read the same bytes.
@Suite("Shell line quoting")
struct ShellLineTests {
  struct Table: Decodable {
    struct Quote: Decodable {
      var word: String
      var out: String?
    }
    struct Split: Decodable {
      var line: String
      var words: [String]?
    }
    struct Entry: Decodable {
      var what: String
      var home: String
      var agent: String
      var launcher: String?
      var cwd: String?
      var ok: Bool
    }
    var quote: [Quote]
    var split: [Split]
    var entries: [Entry]
  }

  static func table() throws -> Table {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Fixtures")
    return try JSONDecoder().decode(Table.self, from: Data(contentsOf: dir.appendingPathComponent("nyx-entry-words.json")))
  }

  @Test func quotingMatchesTheSharedTable() throws {
    for c in try Self.table().quote {
      #expect(ShellLine.quote(c.word) == c.out, "\(c.word.debugDescription)")
      #expect((ShellLine.readChar(c.word) == nil) == (c.out != nil), "\(c.word.debugDescription)")
      if let out = c.out { #expect(ShellLine.split(out) == [c.word]) }
    }
    // the whitespace the two sides used to disagree on is in the table, and refused
    let refused = try Self.table().quote.filter { $0.out == nil }.map(\.word)
    for ch: Unicode.Scalar in ["\u{85}", "\u{FEFF}", "\u{A0}", "\t"] { #expect(refused.contains { $0.unicodeScalars.contains(ch) }, "\(ch.escaped(asASCII: true))") }
  }

  @Test func splittingMatchesTheSharedTable() throws {
    for c in try Self.table().split { #expect(ShellLine.split(c.line) == c.words, "\(c.line.debugDescription)") }
  }
}
