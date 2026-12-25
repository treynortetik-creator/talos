import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The deaf-thread alarm through the manager on real panes (a private tmux server). The stuck session itself is in KeyGuardIntegrationTests.
@Suite("The deaf-thread alarm across relaunches", .serialized, .enabled(if: Rig.hasTmux))
struct DeafThreadIntegrationTests {

  // MARK: whose message waits (owner-waiting.json, as the bridge writes it)

  /// The strange screen from the start, and Claude's empty box once `flip` is called.
  private func deafRig(
    waits: (notice: Double, needsYou: Double, recover: Double) = (1.5, 3, 1.5), _ body: (_ r: WorkerRig, _ flip: () -> Void) throws -> Void
  ) throws {
    let switchFile = TestTemp.base + "talos-deaf-waits-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: [
      "FAKE_REAL_START": "screen:unknown-menu-under-box", "FAKE_REAL_SWITCH": switchFile, "FAKE_REAL_THEN": "empty-input",
    ])
    defer {
      r.teardown()
      unlink(switchFile)
    }
    r.mgr.tune {
      $0.deafAfter = waits
      $0.deafAtWork = (0, 0)  // the session has only just started
    }
    try body(r) { FileManager.default.createFile(atPath: switchFile, contents: nil) }
  }

  /// `since`: when the oldest unread message of the owner's own came; nil: none waits, or it was read.
  private func says(_ r: WorkerRig, since: Double?, at: Double = Date().timeIntervalSince1970) throws {
    let threads = since.map { ["trip": Int($0 * 1000)] } ?? [:]
    try JSONSerialization.data(withJSONObject: ["v": 1, "at": Int(at * 1000), "threads": threads] as [String: Any])
      .write(to: URL(fileURLWithPath: r.talosHome + "/" + OwnerWaiting.name), options: .atomic)
  }

  private func flagged(_ r: WorkerRig) -> Bool { r.mgr.needsYou()["trip"] == WorkerNotice.refusedKind }
  /// The events the Mac's banner is shown for.
  private func banners(_ r: WorkerRig) -> Int {
    r.allEvents.filter { $0 == .needsYou(thread: "trip", prompt: WorkerNotice.refusedKind) }.count
  }
  private func savedSince(_ r: WorkerRig) -> Double? {
    DeafThreadsFile.runs(DeafThreadsFile.read(talosHome: r.talosHome), now: Date().timeIntervalSince1970)["trip"]
  }

  /// The menu line goes when the message is read and comes back for the next one that is stuck; the banner is shown once a run.
  @Test func theMenuLineFollowsTheMessageAndTheBannerComesOnce() throws {
    try deafRig { r, _ in
      try says(r, since: Date().timeIntervalSince1970 - 120)
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(30) { banners(r) == 1 && r.mgr.needsYouSaid()["trip"] == WorkerNotice.refusedKind }, "\(r.allEvents) \(r.why("trip"))")
      try says(r, since: nil)
      #expect(r.wait(10) { r.mgr.needsYouSaid().isEmpty }, "read: \(r.mgr.needsYouSaid())")
      #expect(flagged(r), "the flag stays: \(r.mgr.needsYou())")
      try says(r, since: Date().timeIntervalSince1970 - 120)
      #expect(r.wait(10) { r.mgr.needsYouSaid()["trip"] == WorkerNotice.refusedKind }, "\(r.mgr.needsYouSaid())")
      usleep(1_500_000)  // timing-ok: nothing may come
      #expect(banners(r) == 1, "once a run: \(r.allEvents)")
    }
  }

  /// A relaunch of the app with nothing waiting: still listed at once, since the same moment.
  /// The waits after it are long, so only what was kept can list it.
  @Test func aRelaunchKeepsTheRun() throws {
    try deafRig(waits: (1.5, 600, 1.5)) { r, flip in
      r.mgr.startTicking()
      try r.wake("trip")
      #expect(r.wait(15) { savedSince(r) != nil }, "\(r.why("trip"))")
      let since = try #require(savedSince(r))
      r.makeManager()
      r.mgr.tune {
        $0.deafAfter = (500, 600, 1.5)
        $0.deafAtWork = (0, 0)
      }
      r.firstTick()
      #expect(savedSince(r) == since, "it never drops out, and its time is the same")
      #expect(r.mgr.queue.sync { r.mgr.rt["trip"]?.deaf.watch.noticed == true })
      r.mgr.startTicking()
      usleep(2_000_000)  // timing-ok: nothing may come
      #expect(savedSince(r) == since)
      flip()
      #expect(r.wait(15) { savedSince(r) == nil }, "it clears as ever")
    }
  }

}
