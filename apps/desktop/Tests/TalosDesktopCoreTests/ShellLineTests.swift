import Foundation
import Testing
@testable import TalosDesktopCore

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
  }

  @Test func splittingMatchesTheSharedTable() throws {
    for c in try Self.table().split { #expect(ShellLine.split(c.line) == c.words, "\(c.line.debugDescription)") }
  }
}
