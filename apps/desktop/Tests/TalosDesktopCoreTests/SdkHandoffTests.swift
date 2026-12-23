import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// The app's side of the pane/SDK hand-over files (`SdkHandoff`, `SdkWorkers`), held to the bridge's own reader by the shared vectors
/// (Fixtures/sdk-handoff/vectors.json, read by apps/bridge/test/worker-lifecycle/handoff-vectors.test.ts too).
@Suite("The SDK hand-over files")
struct SdkHandoffTests {
  private func home() throws -> String {
    let h = (TestTemp.base as NSString).appendingPathComponent("talos-handoff-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: h, withIntermediateDirectories: true)
    return h
  }
  private let id = "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11"

  private struct Vectors: Decodable {
    struct Read: Decodable { var sessionId: String?; var owed: Bool }
    struct Case: Decodable { var name: String; var text: String; var read: Read? }
    var cases: [Case]
  }

  @Test func theBridgesVectorsReadTheSameHere() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Fixtures/sdk-handoff/vectors.json")
    let v = try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: url))
    #expect(v.cases.count >= 8)
    for c in v.cases {
      let got = SdkHandoff.parse(Data(c.text.utf8))
      #expect(got == c.read.map { SdkHandoff.Handoff(sessionId: $0.sessionId, owed: $0.owed) }, "\(c.name)")
    }
  }

  @Test func giveWritesTheBridgesFileExactlyAndPrivately() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    #expect(SdkHandoff.give(talosHome: h, thread: "trip", sessionId: id, owed: true))
    let p = SdkHandoff.path(talosHome: h, thread: "trip")
    #expect(try String(contentsOfFile: p, encoding: .utf8) == "{\"session_id\":\"\(id)\",\"owed\":true}\n")
    var st = stat()
    #expect(stat(p, &st) == 0 && st.st_mode & 0o777 == 0o600)
    #expect(SdkHandoff.peek(talosHome: h, thread: "trip") == .init(sessionId: id, owed: true))
    SdkHandoff.remove(talosHome: h, thread: "trip")
    #expect(SdkHandoff.peek(talosHome: h, thread: "trip") == nil)
  }

  @Test func aFailedWriteSaysSoAndABadThreadNameIsRefused() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    #expect(!SdkHandoff.give(talosHome: h, thread: "../x", sessionId: id, owed: false))
    // a file where the thread's folder should be: the write cannot happen, and the caller keeps the thread
    try FileManager.default.createDirectory(atPath: h + "/workers", withIntermediateDirectories: true)
    try "x".write(toFile: h + "/workers/trip", atomically: true, encoding: .utf8)
    #expect(!SdkHandoff.give(talosHome: h, thread: "trip", sessionId: id, owed: false))
  }

  @Test func theRunnerOwnsAThreadWhileItsRegistryListsIt() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    #expect(SdkHandoff.owner(talosHome: h, thread: "trip") == .free)  // no file
    let p = SdkHandoff.workersPath(talosHome: h)
    try #"{"v":1,"threads":{"trip":{"state":"live","error":{"code":"x"},"sdk_switching_until":5}}}"#.write(toFile: p, atomically: true, encoding: .utf8)
    #expect(SdkHandoff.owner(talosHome: h, thread: "trip") == .owns)
    #expect(SdkHandoff.owner(talosHome: h, thread: "garden") == .free)
    try #"{"v":1,"threads":{}}"#.write(toFile: p, atomically: true, encoding: .utf8)
    #expect(SdkHandoff.owner(talosHome: h, thread: "trip") == .free)
    // a file that is not a registry says nothing of who owns what: nobody starts
    for torn in ["", "{", "[]", #"{"threads":[1]}"#] {
      try torn.write(toFile: p, atomically: true, encoding: .utf8)
      #expect(SdkHandoff.owner(talosHome: h, thread: "trip") == .unknown, "\(torn)")
    }
  }

}
