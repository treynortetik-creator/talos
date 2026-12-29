import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("workers.json read entry by entry")
struct WorkersFileReadTests {
  static let sidTrip = "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41"
  static let sidGarden = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
  static let sidTaxes = "11111111-2222-4333-8444-555555555555"
  static let supervisor = #"{"pid":7,"heartbeat_at":"2026-10-30T00:00:00.000Z","workers_supported":true,"main_pane_pid":0}"#

  static func threeThreads(taxes: String? = nil) -> Data {
    let junk = taxes ?? #"{"state":"parked","tmux":"t-taxes","cwd":"/home/alex/agent","session_id":"\#(sidTaxes)","pane_pid":"many"}"#
    return Data(
      """
      {"v":1,"supervisor":\(supervisor),"threads":{
        "trip":{"state":"parked","tmux":"t-trip","cwd":"/home/alex/agent","session_id":"\(sidTrip)"},
        "garden":{"state":"off","tmux":"t-garden","cwd":"/home/alex/agent","session_id":"\(sidGarden)","previous_ids":["\(sidTaxes)"]},
        "taxes":\(junk)}}
      """.utf8)
  }

  static func read(_ d: Data) throws -> WorkersFileRead {
    guard case .read(let r) = WorkersFileRead.read(d) else {
      Issue.record("the file did not read: \(WorkersFileRead.read(d))")
      throw CancellationError()
    }
    return r
  }

  static func root(_ d: Data) throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }

  @Test func aSaveKeepsTheUnreadableEntryByteForByte() throws {
    let first = try Self.read(Self.threeThreads())
    let saved = try WorkersFileRead.encoded(first.file, keeping: first.unreadable)
    let back = try Self.read(saved)
    #expect(back.file.threads["trip"]?.session_id == Self.sidTrip)
    #expect(back.file.threads["garden"]?.session_id == Self.sidGarden)
    #expect(back.file.threads["garden"]?.previous_ids == [Self.sidTaxes])
    #expect(back.unreadable == first.unreadable)
    let kept = try #require(try Self.root(saved)[WorkersFileRead.unreadableKey] as? [String: String])
    let text = try #require(kept["taxes"])
    let value = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    #expect(value["session_id"] as? String == Self.sidTaxes, "the session id of the unreadable entry must be on disk")
    #expect(value["pane_pid"] as? String == "many")
    // `threads` no longer holds it, so a reader of `threads` alone reads the file
    #expect(try Self.root(saved)["threads"].flatMap { $0 as? [String: Any] }?["taxes"] == nil)
    // a second save carries the string on as it is
    let again = try WorkersFileRead.encoded(back.file, keeping: back.unreadable)
    #expect(try Self.read(again).unreadable["taxes"] == text)
  }

  @Test func anEntrySetAsideThatReadsNowComesBack() throws {
    let fixed = #"{\"state\":\"parked\",\"tmux\":\"t-taxes\",\"cwd\":\"/home/alex/agent\",\"session_id\":\"\#(Self.sidTaxes)\"}"#
    let still = #"{\"state\":\"parked\",\"tmux\":\"t-walk\",\"cwd\":7}"#
    let twin = #"{\"state\":\"parked\",\"tmux\":\"t-trip\",\"cwd\":\"/home/alex/other\"}"#
    let d = Data(
      """
      {"v":1,"supervisor":\(Self.supervisor),"threads":{"trip":{"state":"parked","tmux":"t-trip","cwd":"/home/alex/agent"}},
       "\(WorkersFileRead.unreadableKey)":{"taxes":"\(fixed)","walk":"\(still)","trip":"\(twin)"}}
      """.utf8)
    let r = try Self.read(d)
    #expect(r.file.threads["taxes"]?.session_id == Self.sidTaxes)
    #expect(r.file.threads["trip"]?.cwd == "/home/alex/agent")
    #expect(r.unreadable.keys.sorted() == ["trip#", "walk"])
    #expect(r.unreadableThreadIds == ["walk"], "a thread that reads must not be held back by an old copy")
    #expect(r.unreadable["walk"] == still.replacingOccurrences(of: "\\\"", with: "\""))
  }

  @Test(arguments: [
    "not json at all", "[1,2]", "{\"v\":2,\"supervisor\":{},\"threads\":{}}", "{\"v\":1,\"supervisor\":{}}",
    "{\"v\":1,\"threads\":[]}", "{\"v\":1,\"threads\":{},\"unreadable_threads\":[]}", "{\"v\":\"1\",\"threads\":{}}",
  ])
  func aFileThatCannotBeReadIsRefused(text: String) {
    #expect(WorkersFileRead.read(Data(text.utf8)) == .refused, "\(text)")
  }

  @Test func anUnreadableSupervisorBlockKeepsTheThreads() throws {
    let d = Data(
      """
      {"v":1,"supervisor":{"pid":"x"},"threads":{"trip":{"state":"parked","tmux":"t-trip","cwd":"/home/alex/agent","session_id":"\(Self.sidTrip)"}}}
      """.utf8)
    #expect(try Self.read(d).file.threads["trip"]?.session_id == Self.sidTrip)
  }
}
