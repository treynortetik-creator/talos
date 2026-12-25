import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The updater's quick looks: right before the swap of an Update now, and in the new app until its update has settled.
@Suite("Update: quick looks while somebody waits")
struct AutoUpdaterLooksTests {
  typealias Rig = AutoUpdaterTests.Rig

  /// The new app on 1.5.0 with its update pending and the swap gone: only its own healthy report is missing.
  static func newApp(_ r: Rig, healthy: AutoUpdaterTests.Box<Bool>, every: Double = 3600, steady: Double = 20) throws -> AutoUpdater {
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.checkout, old_ref: "main", old_head: r.a, helper_pid: 999_999,
      started_at: ISOTime.string(Date().timeIntervalSince1970))
    p.commit = r.b
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.home + "/auto-update/pending.json"))
    return r.updater(
      version: "1.5.0",
      options: {
        $0.settleLookEvery = every
        $0.healthySteadyFor = steady
      }, hooks: { $0.healthyAfterUpdate = { [healthy] _, _ in healthy.get() } })
  }

  @Test func theLastLookOfAnUpdateNowDoesNotWaitForTheSlowTimer() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(options: { $0.finalLookEvery = 0.05 })  // quietPoll is an hour here
    defer { u.stop() }
    u.tick()
    u.updateNow()
    #expect(waitUntil(timeout: 20, poll: 0.05) { !r.spawns.get().isEmpty }, "\(u.status) \(r.audit())")
  }

  @Test func aMessageDuringThePrepareStillStopsAnUpdateNow() throws {
    let r = try Rig()
    try r.publish()
    let owner = r.owner
    let u = r.updater(
      options: { $0.finalLookEvery = 0.05 },
      hooks: { h in
        let run = h.run
        h.run = { argv, env, limit in
          if argv.contains("--prepare") { owner.set("2026-12-24T18:00:00Z") }
          return run(argv, env, limit)
        }
      })
    defer { u.stop() }
    u.tick()
    u.updateNow()
    #expect(waitUntil(timeout: 20, poll: 0.05) { r.audit().contains("auto_update restore") }, "\(r.audit())")
    #expect(waitUntil(timeout: 5, poll: 0.05) { u.queue.sync { u.finalTimer == nil } }, "the quick looks end: the wait has its slow pace again")
    #expect(r.spawns.get().isEmpty && r.head() == r.a)
  }

  @Test func theNewAppSettlesWithoutTheSlowTimer() throws {
    let r = try Rig()
    let app = try Self.newApp(r, healthy: .init(true), every: 0.05, steady: 0)
    defer { app.stop() }
    app.queue.sync { app.startSettleLooks(after: 0.05) }
    #expect(waitUntil(timeout: 10, poll: 0.05) { app.status == .done(version: "1.5.0") }, "\(app.status) \(r.audit())")
    #expect(waitUntil(timeout: 5, poll: 0.05) { app.queue.sync { app.settleTimer == nil } })
    #expect(r.mainRestarts.get().isEmpty, "a quick look judges; it never restarts Main")
  }

  @Test func theUpdatersStartBeginsTheQuickLooksAndItsStopEndsThem() throws {
    let r = try Rig()
    let app = try Self.newApp(r, healthy: .init(false))
    app.start()
    #expect(app.queue.sync { app.settleTimer != nil })
    app.stop()
    #expect(app.queue.sync { app.settleTimer == nil })
    #expect(r.mainRestarts.get().isEmpty)
  }

  @Test func aReleaseThatFallsOverAfterItsFirstGoodLookIsNotHealthy() throws {
    let r = try Rig()
    let healthy = AutoUpdaterTests.Box(true)
    let app = try Self.newApp(r, healthy: healthy)
    defer { app.stop() }
    app.queue.sync { app.startSettleLooks() }
    /// Looks 2 seconds apart, `after` a pause; whether the update has settled.
    func looks(_ n: Int, ok: Bool = true, after pause: Double = 2) -> Bool {
      healthy.set(ok)
      for i in 0..<n {
        r.clock.edit { $0 += i == 0 ? pause : 2 }
        app.tick()
      }
      return app.status == .done(version: "1.5.0")
    }
    #expect(!looks(10), "18 good seconds are not enough")
    #expect(!looks(1, ok: false) && !looks(10), "it fell over: the count starts again")
    #expect(!looks(10, after: 30), "nobody looked for 30 seconds: the count starts again")
    #expect(looks(1), "good for 20 seconds: \(r.audit())")
  }
}
