import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// The menu's SDK thread rows and "Open terminal" (SdkMenu, SdkTerminalFlip), held to the bridge's flip by Fixtures/sdk-handoff/flip.json
/// (apps/bridge/test/sdk-thread/mac-flip-record.test.ts reads it too).
@Suite("The menu's SDK threads and Open terminal")
struct SdkMenuTests {
  private func home() throws -> String {
    let h = (TestTemp.base as NSString).appendingPathComponent("talos-handoff-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: h, withIntermediateDirectories: true)
    return h
  }
  private let threads = [(id: "trip", name: "Trip"), (id: "garden", name: "garden")]
  private func ok(_ s: String) -> SdkWorkers.Read { SdkWorkers.parse(Data(s.utf8)) }

  @Test func eachSdkThreadShowsItsStateInPlainWords() {
    let w = ok(#"{"v":1,"threads":{"trip":{"state":"busy"},"garden":{"state":"live"}}}"#)
    let s = SdkMenu.snapshot(threads: threads, workers: w, bridge: .healthy)
    #expect(s.rows.map(\.title) == ["Trip: Working", "garden: Ready"])
    #expect(!s.stale && s.note == nil)
    #expect(s.rows.filter(\.canOpenTerminal).count == 2)
  }


  @Test(arguments: [BridgeStatus.Health.dead, .stale, .superseded])
  func aBridgeThatIsNotRunningMakesTheNumbersLastKnownAndOffersNoTerminal(h: BridgeStatus.Health) {
    let w = ok(#"{"v":1,"threads":{"trip":{"state":"busy"}}}"#)
    let s = SdkMenu.snapshot(threads: threads, workers: w, bridge: h)
    #expect(s.stale)
    #expect(s.rows.first?.title == "Trip: Working (last known)")
    #expect(s.note == SdkMenu.staleNote)
    #expect(s.rows.filter(\.canOpenTerminal).isEmpty)
  }

  // MARK: Open terminal

  private func put(_ h: String, _ config: String) throws {
    try config.write(toFile: h + "/config.json", atomically: true, encoding: .utf8)
  }
  private func json(_ path: String) throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
  }
  private let cfg = #"{"os_sandbox":true,"threads":[{"id":"general","kind":"fixed"},{"id":"trip","kind":"fixed","session":"dedicated","runtime":"sdk","name":"Trip","session_opts":{"cwd":"/home/alex/trip"}}]}"#

  @Test func openTerminalPutsTheThreadOnTheCliAtTheReturnTimeAndKeepsTheRestOfTheConfig() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    try put(h, cfg)
    chmod(h + "/config.json", 0o640)
    #expect(SdkTerminalFlip.open(talosHome: h, thread: "trip", nowMs: 1_800_000_000_000) == .flipped)
    let c = try json(h + "/config.json")
    let trip = try #require((c["threads"] as? [[String: Any]])?.first { $0["id"] as? String == "trip" })
    #expect(trip["runtime"] == nil, "the config's word for cli is no runtime key")
    #expect(trip["name"] as? String == "Trip" && trip["session"] as? String == "dedicated")
    #expect((trip["session_opts"] as? [String: Any])?["cwd"] as? String == "/home/alex/trip")
    #expect(c["os_sandbox"] as? Bool == true)
    var st = stat()
    #expect(stat(h + "/config.json", &st) == 0 && st.st_mode & 0o777 == 0o640, "the config keeps its mode")
    let rec = try json(h + "/terminal-flips.json")
    let r = try #require(rec["trip"] as? [String: Any])
    #expect((r["deadline"] as? NSNumber)?.int64Value == Int64(1_800_000_900_000), "\(String(describing: r["deadline"]))")
    #expect(r["by"] as? String == "terminal" && r["from"] as? String == "sdk" && r["wrote"] as? String == "cli")
    #expect(stat(h + "/terminal-flips.json", &st) == 0 && st.st_mode & 0o777 == 0o600)
    try #expect(String(decoding: try Data(contentsOf: URL(fileURLWithPath: h + "/terminal-flips.json")), as: UTF8.self).contains("\"deadline\" : 1800000900000"), "an integer, as the bridge writes it")
  }

  @Test func anUnreadableConfigOrRecordFileChangesNothing() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    try put(h, "{")
    if case .failed = SdkTerminalFlip.open(talosHome: h, thread: "trip", nowMs: 1) {} else { Issue.record("a torn config was written over") }
    try put(h, cfg)
    try "[".write(toFile: h + "/terminal-flips.json", atomically: true, encoding: .utf8)
    if case .failed = SdkTerminalFlip.open(talosHome: h, thread: "trip", nowMs: 1) {} else { Issue.record("a torn record file was written over") }
    try #expect(try String(contentsOfFile: h + "/config.json", encoding: .utf8) == cfg, "the config was changed without a record to give it back")
    try #expect(try String(contentsOfFile: h + "/terminal-flips.json", encoding: .utf8) == "[")
  }
}
