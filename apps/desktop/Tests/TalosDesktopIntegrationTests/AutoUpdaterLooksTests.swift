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
  static func newApp(_ r: Rig, healthy: AutoUpdaterTests.Box<Bool>) throws -> AutoUpdater {
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.checkout, old_ref: "main", old_head: r.a, helper_pid: 999_999,
      started_at: ISOTime.string(Date().timeIntervalSince1970))
    p.commit = r.b
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.home + "/auto-update/pending.json"))
    return r.updater(
      version: "1.5.0", options: { $0.settleLookEvery = 3600 },
      hooks: { $0.healthyAfterUpdate = { [healthy] _, _ in healthy.get() } })
  }

  @Test(arguments: [true, false]) func aMessageDuringPrepareRestoresTheFolder(automatic: Bool) throws {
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
    if automatic {
      r.busy.set(["main busy"])
      u.start()
      u.tick()
      r.wallShift.set(3600)
      r.clock.edit { $0 += 179.9 }
      u.queue.sync {
        u.timer?.schedule(deadline: .now() + 3600 * waitScale, repeating: 3600)
        u.tickLocked()
        #expect(r.head() == r.a && !r.audit().contains("auto_update prepared"))
        r.clock.edit { $0 += 0.1 }
      }
    } else { u.updateNow() }
    #expect(waitUntil(timeout: 20, poll: 0.05) { r.audit().contains("auto_update restore") }, "\(r.audit())")
    #expect(waitUntil(timeout: 5, poll: 0.05) { u.queue.sync { u.finalTimer == nil } }, "the quick looks end: the wait has its slow pace again")
    #expect(r.spawns.get().isEmpty && r.head() == r.a)
  }

  @Test func aReleaseThatFallsOverAfterItsFirstGoodLookIsNotHealthy() throws {
    let r = try Rig()
    let healthy = AutoUpdaterTests.Box(true)
    let app = try Self.newApp(r, healthy: healthy)
    defer { app.stop() }
    app.queue.sync { app.startSettleLooks() }
    func looks(_ n: Int, ok: Bool = true, after pause: Double = 2) -> UpdateStatus {
      healthy.set(ok)
      for i in 0..<n {
        r.clock.edit { $0 += i == 0 ? pause : 2 }
        app.tick()
      }
      return app.status
    }
    #expect(app.options.healthySteadyFor == 20)
    let finishing = looks(1)
    #expect(finishing.isBusy && finishing.words.headline == "Your agent is ready. Finishing the last checks.")
    #expect(PhoneUpdateStatus.of(finishing, installed: "1.5.0", skipped: [:], now: 0, asked: nil).agent_ready == true)
    #expect(looks(9) == finishing, "18 good seconds are not enough")
    #expect(looks(1, ok: false).words.headline == "Restarting your agent")
    #expect(looks(10) == finishing, "it fell over: the count starts again")
    #expect(looks(10, after: 30) == finishing, "nobody looked for 30 seconds: the count starts again")
    #expect(looks(1) == .done(version: "1.5.0"), "good for 20 seconds: \(r.audit())")
  }
}
