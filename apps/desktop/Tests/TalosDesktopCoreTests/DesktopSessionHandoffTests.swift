import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// The app's reader of the SDK host's session-id file (docs/desktop-session-handoff.md): what a valid file gives, every way a file can be wrong
/// (deleted and reported bad, never applied), and the leftover of a cut-short take.
@Suite("The session-id hand-off file")
struct DesktopSessionHandoffTests {
  private let a = "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11"
  private let b = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5"

  private func home() throws -> String {
    let h = (TestTemp.base as NSString).appendingPathComponent("talos-handoff-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: h, withIntermediateDirectories: true)
    return h
  }

  private func take(_ h: String) -> [DesktopSessionHandoff.Taken] {
    var got: [DesktopSessionHandoff.Taken] = []
    DesktopSessionHandoff.consume(talosHome: h) { got.append($0) }
    return got
  }

  private func gone(_ h: String) -> Bool {
    !FileManager.default.fileExists(atPath: DesktopSessionHandoff.path(talosHome: h))
      && !FileManager.default.fileExists(atPath: DesktopSessionHandoff.takenPath(talosHome: h))
  }

  @Test func aValidFileGivesItsValuesAndIsDeleted() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    try Data(#"{"v":1,"id":"\#(a)","previous_ids":["\#(b)"],"conversation_seen":"\#(a)","at":"2026-12-06T10:00:00.000Z"}"#.utf8)
      .write(to: URL(fileURLWithPath: DesktopSessionHandoff.path(talosHome: h)))
    #expect(DesktopSessionHandoff.isPending(talosHome: h))
    let want = DesktopSessionHandoff.Handoff(id: a, previousIds: [b], conversationSeen: a, at: "2026-12-06T10:00:00.000Z")
    #expect(take(h) == [.handoff(want)])
    #expect(gone(h))
    #expect(!DesktopSessionHandoff.isPending(talosHome: h))
  }

  @Test func aNullConversationSeenStaysNil() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    try Data(#"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#.utf8)
      .write(to: URL(fileURLWithPath: DesktopSessionHandoff.path(talosHome: h)))
    #expect(take(h) == [.handoff(.init(id: a, previousIds: [], conversationSeen: nil, at: "2026-12-06T10:00:00Z"))])
  }

  @Test func everyInvalidFileIsReportedBadAndDeleted() throws {
    let cases: [(String, String)] = [
      ("another version", #"{"v":2,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("no version", #"{"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("uppercase id", #"{"v":1,"id":"\#(a.uppercased())","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("not an id", #"{"v":1,"id":"nope","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("bad previous id", #"{"v":1,"id":"\#(a)","previous_ids":["\#(b)","zzz"],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("uppercase previous id", #"{"v":1,"id":"\#(a)","previous_ids":["\#(b.uppercased())"],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("seen is another id", #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":"\#(b)","at":"2026-12-06T10:00:00Z"}"#),
      ("seen is not a string", #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":7,"at":"2026-12-06T10:00:00Z"}"#),
      ("not JSON", #"{"v":1,"id":"#),
      ("not an object", "[1]"),
      ("no id", #"{"v":1,"previous_ids":[],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("no previous_ids", #"{"v":1,"id":"\#(a)","conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#),
      ("no conversation_seen", #"{"v":1,"id":"\#(a)","previous_ids":[],"at":"2026-12-06T10:00:00Z"}"#),
      ("no at", #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null}"#),
      ("at is not a time", #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"yesterday"}"#),
      ("at is a bare number", #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"1"}"#),
      ("at is not a string", #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":5}"#),
    ]
    for (name, text) in cases {
      let h = try home()
      defer { try? FileManager.default.removeItem(atPath: h) }
      try Data(text.utf8).write(to: URL(fileURLWithPath: DesktopSessionHandoff.path(talosHome: h)))
      #expect(take(h) == [.bad], "\(name)")
      #expect(gone(h), "\(name): deleted")
    }
  }

  @Test func aLeftoverTakeIsFinishedBeforeANewerFile() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    let old = #"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T09:00:00Z"}"#
    let new = #"{"v":1,"id":"\#(b)","previous_ids":["\#(a)"],"conversation_seen":null,"at":"2026-12-06T10:00:00Z"}"#
    try Data(old.utf8).write(to: URL(fileURLWithPath: DesktopSessionHandoff.takenPath(talosHome: h)))
    try Data(new.utf8).write(to: URL(fileURLWithPath: DesktopSessionHandoff.path(talosHome: h)))
    let got = take(h)
    #expect(got.count == 2)
    guard case .handoff(let first) = got[0], case .handoff(let second) = got[1] else { Issue.record("\(got)"); return }
    #expect(first.id == a && second.id == b, "the newer one is applied last, so it wins")
    #expect(gone(h))
  }

  @Test func aLeftoverAloneIsFinishedAndNothingIsTakenWhenThereIsNoFile() throws {
    let h = try home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    #expect(!DesktopSessionHandoff.consume(talosHome: h) { _ in })
    try Data(#"{"v":1,"id":"\#(a)","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T09:00:00Z"}"#.utf8)
      .write(to: URL(fileURLWithPath: DesktopSessionHandoff.takenPath(talosHome: h)))
    #expect(DesktopSessionHandoff.isPending(talosHome: h))
    #expect(take(h).count == 1)
    #expect(gone(h))
  }
}
