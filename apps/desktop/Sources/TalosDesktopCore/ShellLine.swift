import Foundation

/// A command line Talos writes for Claude Code to run through a shell (a headersHelper), and the reading of one back. The twin of
/// apps/bridge/src/guards/command-line.ts; both are checked against Tests/Fixtures/nyx-entry-words.json.
///
/// The grammar, the same on both sides: a line is words joined by one plain space; a word is either unquoted (not empty, no plain space) or exactly one
/// single-quoted span covering the whole word (it may hold plain spaces, and be empty). No word holds a refused character.
enum ShellLine {
  /// The shell's own marks.
  private static let marks = Set(";&|<>$`\\\"'*?(){}[]!#~".unicodeScalars)

  /// Code point ranges refused in a word, the bridge's list: the controls, DEL, the C1 controls and no-break space (U+0000-U+001F, U+007F-U+00A0), U+1680,
  /// U+2000-U+200F, U+2028-U+202F, U+205F-U+206F, U+3000, U+FEFF.
  private static let refused: [ClosedRange<UInt32>] = [
    0x00...0x1F, 0x7F...0xA0, 0x1680...0x1680, 0x2000...0x200F, 0x2028...0x202F, 0x205F...0x206F, 0x3000...0x3000, 0xFEFF...0xFEFF,
  ]

  private static func reads(_ s: Unicode.Scalar) -> Bool { marks.contains(s) || refused.contains { $0.contains(s.value) } }

  /// The first character of `word` a shell would read or a line could not carry (a plain space does not count: `quote` quotes it), or nil. Letters outside
  /// ASCII, such as é, are fine.
  static func readChar(_ word: String) -> Character? {
    word.unicodeScalars.first(where: reads).map(Character.init)
  }

  /// `word` as one shell word: as it is, or in single quotes when it has a plain space (or is empty); nil when it holds a refused character.
  static func quote(_ word: String) -> String? {
    if readChar(word) != nil { return nil }
    return word.isEmpty || word.contains(" ") ? "'" + word + "'" : word
  }

  /// The words of a line written with `quote`, or nil when the line is anything else (a quote in the middle of a word, an unclosed quote, a double quote,
  /// a backslash, a second space, other whitespace).
  static func split(_ line: String) -> [String]? {
    let cs = Array(line.unicodeScalars)
    var out: [String] = []
    var i = 0
    while true {
      var w = String.UnicodeScalarView()
      if i < cs.count, cs[i] == "'" {
        i += 1
        while i < cs.count, cs[i] != "'" {
          if reads(cs[i]) { return nil }
          w.append(cs[i])
          i += 1
        }
        if i >= cs.count { return nil }
        i += 1
      } else {
        while i < cs.count, cs[i] != " " {
          if reads(cs[i]) { return nil }
          w.append(cs[i])
          i += 1
        }
        if w.isEmpty { return nil }
      }
      out.append(String(w))
      if i == cs.count { return out }
      if cs[i] != " " { return nil }
      i += 1
    }
  }
}
