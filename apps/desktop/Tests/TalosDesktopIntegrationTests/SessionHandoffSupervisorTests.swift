import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The SDK host's session-id hand-off (docs/desktop-session-handoff.md) applied by the real supervisor: Main's new id reaches desktop.json, and the
/// two cases that must not apply (a pane running on another id, a file older than the last adopted id) delete the file instead.
@Suite("Session hand-off (real supervisor)", .serialized)
struct SessionHandoffSupervisorTests {
  static let oldId = "11111111-2222-4333-8444-555555555555"
  static let newId = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5"
  static let earlierId = "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11"

  private func rig(runtime: String = "sdk") throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh", session: .init(id: Self.oldId, previousIds: [], confirmedAt: "2026-12-01T00:00:00Z")) {
      $0.args = ["--dangerously-skip-permissions"]
    }
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = ["runtime": runtime]
    try JSONSerialization.data(withJSONObject: o).write(to: url)
    return r
  }

  private func put(_ r: Rig, id: String = newId, previous: [String] = [], seen: Bool = true, at: String = "2099-01-01T00:00:00.000Z") throws {
    let seenText = seen ? "\"\(id)\"" : "null"
    let text = #"{"v":1,"id":"\#(id)","previous_ids":\#(previous.map { "\"\($0)\"" }.joined(separator: ",").wrapped),"conversation_seen":\#(seenText),"at":"\#(at)"}"#
    try Data(text.utf8).write(to: URL(fileURLWithPath: DesktopSessionHandoff.path(talosHome: r.talosHome)))
  }

  private func apply(_ r: Rig) {
    r.sup.applySessionHandoff(talosHome: r.talosHome)
    r.sup.drain()
  }

  private func onDisk(_ r: Rig) throws -> DesktopConfig.Session {
    guard case .loaded(let c) = ConfigFile.read(r.configPath) else { throw ConfigGone() }
    return c.session
  }
  private struct ConfigGone: Error {}

  private func fileGone(_ r: Rig) -> Bool { !DesktopSessionHandoff.isPending(talosHome: r.talosHome) }

  @Test func anSdkMainsNewIdReachesTheSessionAndTheFile() throws {
    let r = try rig()
    defer { r.teardown() }
    try put(r, previous: [Self.earlierId])
    apply(r)
    let s = r.sup.currentConfig().session
    #expect(s.id == Self.newId)
    #expect(s.previousIds == [Self.earlierId, Self.oldId], "the bridge's list, then the old id, newest last")
    #expect(s.conversationSeen == Self.newId)
    #expect(r.audit.contains("session_id_changed from=\(Self.oldId) to=\(Self.newId)"), Comment(rawValue: r.audit))
    #expect(fileGone(r))
    let disk = try onDisk(r)
    #expect(disk.id == Self.newId && disk.conversationSeen == Self.newId && disk.previousIds == s.previousIds, "desktop.json has it")
  }

  @Test func aLaterUnrelatedSaveKeepsTheAdoptedId() throws {
    let r = try rig()
    defer { r.teardown() }
    try put(r)
    apply(r)
    // what the settings window does: its copy is the supervisor's current config, one switch changed, the whole thing saved
    var c = r.sup.currentConfig()
    c.autoUpdate.toggle()
    r.sup.updateConfig(c)
    r.sup.drain()
    #expect(try onDisk(r).id == Self.newId, "the toggle's save did not write the old session back")
    #expect(try onDisk(r).previousIds == [Self.oldId])
  }

  @Test func theCapOfFivePreviousIdsKeepsTheNewest() throws {
    let r = try rig()
    defer { r.teardown() }
    let many = (0..<6).map { "00000000-0000-4000-8000-00000000000\($0)" }
    try put(r, previous: many)
    apply(r)
    let p = r.sup.currentConfig().session.previousIds
    #expect(p == Array(many.suffix(4)) + [Self.oldId], "\(p)")
  }

  @Test func theSameIdChangesOnlyConversationSeenWithNoAuditLine() throws {
    let r = try rig()
    defer { r.teardown() }
    try put(r, id: Self.oldId, previous: [Self.earlierId])
    apply(r)
    let s = r.sup.currentConfig().session
    #expect(s.id == Self.oldId && s.previousIds.isEmpty && s.confirmedAt != nil, "only conversation_seen may change")
    #expect(s.conversationSeen == Self.oldId)
    #expect(try onDisk(r).conversationSeen == Self.oldId)
    #expect(!r.audit.contains("session_id_changed"))
    #expect(fileGone(r))
  }

  @Test func aNullSeenStaysNil() throws {
    let r = try rig()
    defer { r.teardown() }
    try put(r, seen: false)
    apply(r)
    #expect(r.sup.currentConfig().session.id == Self.newId && r.sup.currentConfig().session.conversationSeen == nil)
  }

  @Test func aBadFileIsDeletedAuditedAndChangesNothing() throws {
    let r = try rig()
    defer { r.teardown() }
    try Data(#"{"v":1,"id":"NOPE"}"#.utf8).write(to: URL(fileURLWithPath: DesktopSessionHandoff.path(talosHome: r.talosHome)))
    apply(r)
    #expect(r.sup.currentConfig().session.id == Self.oldId)
    #expect(r.audit.contains("session_handoff_bad"), Comment(rawValue: r.audit))
    #expect(fileGone(r))
  }

  @Test func aLivePaneOnAnotherIdDeletesTheFileAndChangesNothing() throws {
    let r = try rig(runtime: "cli")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.childPid != nil }, "\(r.phase()), audit: \(r.audit)")
    try put(r)
    apply(r)
    #expect(r.sup.currentConfig().session.id == Self.oldId, "the pane's own id is the truth")
    #expect(r.audit.contains("session_handoff_stale id=\(Self.newId) reason=pane_live"), Comment(rawValue: r.audit))
    #expect(fileGone(r), "not left to roll Main back when the pane stops")
    #expect(!r.audit.contains("session_id_changed"))
  }

  @Test func aFileOlderThanTheLastAdoptedIdIsDeleted() throws {
    let r = try rig()
    defer { r.teardown() }
    try put(r)  // adopted: now the app has an adopted-id time
    apply(r)
    #expect(r.sup.currentConfig().session.id == Self.newId)
    try put(r, id: Self.earlierId, at: "2020-01-01T00:00:00.000Z")
    apply(r)
    #expect(r.sup.currentConfig().session.id == Self.newId, "the old file did not roll the id back")
    #expect(r.audit.contains("session_handoff_stale id=\(Self.earlierId) reason=older"), Comment(rawValue: r.audit))
    #expect(fileGone(r))
  }

  /// One look that finds a leftover `.taken` (A, older `at`) and a file (B, newer `at`): B is applied last and wins. The first applied file
  /// must not make the second look "older" (the app's wall clock is not the bridge's `at`).
  @Test func aLeftoverTakenThenANewerFileInOneLookEndsOnTheNewerOne() throws {
    let r = try rig()
    defer { r.teardown() }
    let aText = #"{"v":1,"id":"\#(Self.earlierId)","previous_ids":[],"conversation_seen":null,"at":"2026-12-06T09:00:00.000Z"}"#
    try Data(aText.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/" + DesktopSessionHandoff.takenName))
    try put(r, previous: [Self.earlierId], at: "2026-12-06T10:00:00.000Z")
    apply(r)
    let s = r.sup.currentConfig().session
    #expect(s.id == Self.newId, "B wins: \(s.id ?? "-"), audit: \(r.audit)")
    #expect(!r.audit.contains("reason=older"), Comment(rawValue: r.audit))
    #expect(fileGone(r))
  }

  @Test func theCallbackSaysWhetherAFileWasTaken() throws {
    let r = try rig()
    defer { r.teardown() }
    let got = TookLog<[Bool]>([])
    r.sup.applySessionHandoff(talosHome: r.talosHome) { t in got.mutate { $0.append(t) } }
    r.sup.drain()
    try put(r)
    r.sup.applySessionHandoff(talosHome: r.talosHome) { t in got.mutate { $0.append(t) } }
    r.sup.drain()
    #expect(got.value == [false, true])
  }

  @Test func aFileWithNoAdoptedIdYetIsAppliedWhateverItsTime() throws {
    let r = try rig()
    defer { r.teardown() }
    try put(r, at: "2020-01-01T00:00:00.000Z")
    apply(r)
    #expect(r.sup.currentConfig().session.id == Self.newId)
  }
}

private final class TookLog<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var v: T
  init(_ v: T) { self.v = v }
  var value: T { lock.lock(); defer { lock.unlock() }; return v }
  func mutate(_ f: (inout T) -> Void) { lock.lock(); defer { lock.unlock() }; f(&v) }
}

private extension String {
  /// `[a,b]` around a comma list.
  var wrapped: String { "[" + self + "]" }
}
