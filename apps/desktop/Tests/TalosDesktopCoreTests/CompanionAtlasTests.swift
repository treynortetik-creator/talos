import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

let companionFixtureDir: String = {
  let here = URL(fileURLWithPath: #filePath)
  return here.appendingPathComponent("../../Fixtures/companion").standardized.path
}()

let companionResourcesDir: String = {
  let here = URL(fileURLWithPath: #filePath)
  return here.appendingPathComponent("../../../Resources/companion").standardized.path
}()

@Suite("Companion atlas")
struct CompanionAtlasTests {
  func load(_ dir: String = companionFixtureDir) throws -> CompanionAtlas {
    let data = try #require(FileManager.default.contents(atPath: dir + "/companion.json"))
    return try CompanionAtlas.decode(data).get()
  }

  /// Runs in whichever of C-ART or C-PANEL merges last (spec section 10, class 1): when the real atlas is committed it must
  /// parse and carry every clip the reducer can ask for.
  @Test(.enabled(if: FileManager.default.fileExists(atPath: companionResourcesDir + "/companion.json")))
  func theCommittedAtlasParsesAndHasEveryClipTheReducerAsksFor() throws {
    let a = try load(companionResourcesDir)
    for name in ["idle", "waving", "waiting", "failed", "running", "jumping", "review", "talking", "statue", "landed", "running-left", "running-right"] {
      #expect(a.clip(name) != nil, "missing clip \(name)")
    }
    for s in CompanionAtlas.Sheet.allCases where s != .talosTree {  // the tree sheet is the Christmas folder's alone
      for scale in [1, 2] {
        #expect(FileManager.default.fileExists(atPath: companionResourcesDir + "/" + s.fileName(scale: scale)), "\(s.fileName(scale: scale))")
      }
    }
  }

}

@Suite("Companion phrases")
struct CompanionPhraseTests {
  static let hostile = [
    "Line\nbreak\r\nand\ttab", "\u{202E}evil\u{202C} name", "a\u{200F}b\u{200B}c", String(repeating: "x", count: 500),
    "**bold** [link](http://x) `code`", "   ", "", "tab\u{2028}sep\u{2029}x", "\u{0007}bell\u{0000}nul",
  ]

}
