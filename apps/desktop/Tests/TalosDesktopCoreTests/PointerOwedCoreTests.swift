import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("workers.json owed pointer")
struct PointerOwedCoreTests {
  private func file(_ extra: String) -> Data {
    Data(
      """
      {"v":1,"supervisor":{"pid":7,"heartbeat_at":"2026-10-30T00:00:00.000Z","workers_supported":true,"main_pane_pid":0},
       "threads":{"trip":{"state":"live","tmux":"t-trip","cwd":"/tmp/x"\(extra)}}}
      """.utf8)
  }

  private func keys(_ f: WorkersFile) throws -> Set<String> {
    let root = try #require(try JSONSerialization.jsonObject(with: f.encoded()) as? [String: Any])
    let e = try #require((root["threads"] as? [String: Any])?["trip"] as? [String: Any])
    return Set(e.keys)
  }

  @Test func theOwedFieldsSurviveALoadAndAWrite() throws {
    let f = try #require(WorkersFile.decode(file(",\"pointer_owed_until\":\"2026-10-30T00:02:00.000Z\",\"enter_owed\":true")))
    let k = try keys(f)
    #expect(k.contains("pointer_owed_until") && k.contains("enter_owed"), "\(k)")
    let again = try #require(WorkersFile.decode(f.encoded()))
    #expect(again == f)
  }
}

@Suite("owed pointer constants and the box text")
struct PointerOwedConstantsTests {
  @Test func thePaneModeIsReadStrictly() {
    #expect(TmuxCommands.parseInMode("0\n") == false)
    #expect(TmuxCommands.parseInMode("1\n") == true)
    for unread in ["", "\n", "00", "01", "10", "2", "-0", "0x", "yes", "0\n0\n", "0\n1\n", "#{pane_in_mode}", "no such pane"] {
      #expect(TmuxCommands.parseInMode(unread) == nil, "\(unread.debugDescription)")
    }
  }
}
