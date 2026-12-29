import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Update now and the thread agents: Main's turn and a busy thread agent are both waited for as long as they run (until the 2 hours every wait has), and
/// "Update now anyway" is the only way past a thread. The same real rig as ForcedUpdateWaitTests.
@Suite("Update now: thread agents are waited for like Main")
struct ForcedThreadWaitTests {
  typealias Rig = AutoUpdaterTests.Rig

  static let busyThread = "thread ari_s_cc_skill busy"

  static func ready(_ r: Rig, real: Bool = true, options: (@Sendable (inout AutoUpdater.Options) -> Void)? = nil) throws -> AutoUpdater {
    try r.publish()
    let u = r.updater(
      realSwap: real, options: options,
      hooks: { h in
        h.draftPlan = { .none }
        h.threadName = { $0 == "ari_s_cc_skill" ? "Ari Skill" : $0 }
      })
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    return u
  }

  static func steps(_ r: Rig, _ u: AutoUpdater, _ n: Int) {
    for _ in 0..<n { ForcedUpdateWaitTests.step(r, u) }
  }

  /// Inside the updater's own folder, which only this app can open.
  var markerPath: (Rig) -> String { { $0.home + "/auto-update/update-interrupted.json" } }

  /// "Update now anyway" names the busy thread for the bridge (the Send again card), as before.
  @Test func updateNowAnywayWritesTheListOfCutOffThreadsPrivately() throws {
    let r = try Rig()
    r.busy.set([Self.busyThread])
    let u = try Self.ready(r)
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 4)
    u.skipThreadWait()
    u.queue.sync {}
    Self.steps(r, u, 5)
    #expect(r.spawns.get().count == 1, "\(u.status)\n\(r.audit())")
    func mode(_ p: String) -> Int { ((try? FileManager.default.attributesOfItem(atPath: p)[.posixPermissions]) as? Int) ?? -1 }
    #expect(mode(markerPath(r)) == 0o600, "the file is the app's alone")
    #expect(mode(r.home + "/auto-update") == 0o700, "and so is its folder")
    let raw = try String(contentsOfFile: markerPath(r), encoding: .utf8)
    let o = try #require(try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
    #expect(o["threads"] as? [String] == ["ari_s_cc_skill"] && o["v"] as? Int == 1 && o["at"] is String)
    let commit = try #require(o["commit"] as? String)
    #expect(commit.count == 40 && commit.allSatisfy { $0.isHexDigit }, "bound to the release's commit, not its version name: \(commit)")
    #expect(o["version"] as? String == "1.5.0")
  }

  /// Old code: the failed write was logged and the update went on, cutting the thread off with no list to send it again from.
  @Test func updateNowAnywayStopsBeforeUpdatingWhenTheListCannotBeSaved() throws {
    let r = try Rig()
    r.busy.set([Self.busyThread])
    // a folder where the list goes (with something in it): the list cannot be written there
    try FileManager.default.createDirectory(atPath: markerPath(r), withIntermediateDirectories: true)
    try "x".write(toFile: markerPath(r) + "/keep", atomically: true, encoding: .utf8)
    let u = try Self.ready(r)
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 2)
    u.skipThreadWait()
    u.queue.sync {}
    Self.steps(r, u, 10)
    #expect(r.spawns.get().isEmpty, "nothing was swapped: \(u.status)\n\(r.audit())")
    #expect(r.head() == r.a && r.branch() == "main", "the code folder is back where it was")
    guard case .failed(let line, _, _) = u.status else {
      Issue.record("expected a plain failure line, got \(u.status)")
      return
    }
    #expect(line == AutoUpdate.interruptedListLine("1.5.0", old: "1.4.0"), "\(line)")
    // once the list can be written, an Update now goes through
    try FileManager.default.removeItem(atPath: markerPath(r))
    r.busy.set([])
    r.clock.edit { $0 += AutoUpdate.postponeFor }
    u.updateNow()
    u.queue.sync {}
    Self.steps(r, u, 8)
    #expect(r.spawns.get().count == 1, "\(u.status)\n\(r.audit())")
  }
}
