import Foundation
import Testing

@testable import TalosDesktopCore

/// The verdicts the Mac's reader (`PaneSelect`) and the Linux supervisor's (apps/bridge/src/supervisor/pane-select.ts) are both checked against:
/// Fixtures/pane-select-vectors.json, read by apps/bridge/test/supervisor/pane-select.test.ts too. Every capture and synthetic screen: read exactly
/// as the table says (kind, card subject, the text an answer is tied to, byte for byte), and nothing the table does not list is read.
@Suite("PaneSelect shared verdicts")
struct PaneSelectVectorsTests {
  struct Table: Decodable {
    struct Verdict: Decodable {
      var kind: String
      var subject: String
      var offered: [String]
      var bound: String
    }
    var screens: [String: Verdict]
    var hostile: [String: [String]]
  }

  @Test func everyHostileScreenIsNotRead() throws {
    let table = try JSONDecoder().decode(Table.self, from: Data(contentsOf: KeyGuardTests.fixtures.appendingPathComponent("pane-select-vectors.json")))
    #expect(table.hostile.count >= 6)
    for (name, rows) in table.hostile {
      #expect(PaneSelect.read(rows: rows) == nil, "\(name)")
    }
  }

  @Test func everyScreenReadsAsTheSharedTableSays() throws {
    let fix = KeyGuardTests.fixtures
    let table = try JSONDecoder().decode(Table.self, from: Data(contentsOf: fix.appendingPathComponent("pane-select-vectors.json")))
    var walked = 0
    var read = Set<String>()
    let dirs = try FileManager.default.contentsOfDirectory(atPath: fix.path).filter { $0.hasPrefix("real") || $0 == "synthetic" }
    for dir in dirs {
      let all = FileManager.default.enumerator(atPath: fix.appendingPathComponent(dir).path)
      while let n = all?.nextObject() as? String {
        guard n.hasSuffix(".txt"), !n.hasSuffix(".ansi.txt") else { continue }
        let rel = "\(dir)/\(n)"
        walked += 1
        // the rows as the Linux test's parseCapture makes them: carriage returns dropped, trailing blank rows dropped
        var rows = try String(contentsOf: fix.appendingPathComponent(rel), encoding: .utf8).replacingOccurrences(of: "\r", with: "")
          .split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        while let l = rows.last, l.trimmingCharacters(in: .whitespaces).isEmpty { rows.removeLast() }
        // a menu no reader names (generic_select) is a Mac-only card: Linux has no port of it, so the shared table leaves it out
        guard let s = PaneSelect.read(rows: rows), s.kind != .genericSelect else { continue }
        read.insert(rel)
        guard let want = table.screens[rel] else {
          Issue.record("the Mac reads \(rel), the table does not")
          continue
        }
        #expect(s.kind.rawValue == want.kind, "\(rel)")
        #expect(Array(s.displaySubject.utf8) == Array(want.subject.utf8), "\(rel)")
        #expect(Array(s.bound.utf8) == Array(want.bound.utf8), "\(rel)")
        // the table's buttons are the ones one key answers; the Mac adds the two that take several
        let extra = [PaneSelect.otherLabel, UsageLimitScreen.switchLabel]
        #expect(PaneSelect.offered(s).filter { !extra.contains($0) } == want.offered, "\(rel)")
      }
    }
    #expect(read == Set(table.screens.keys))
    #expect(walked > 150, "walked \(walked)")
  }
}
