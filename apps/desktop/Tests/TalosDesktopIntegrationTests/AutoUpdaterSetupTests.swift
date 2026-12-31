import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1872: a Mac whose setup never finished (Main has never come up) could never update: every gate asked for a healthy Main. The three gates
/// before the swap skip the Main questions there, the pending record says so, and the new app proves itself by being up on the version.
@Suite("Update: a Mac whose setup never finished can update")
struct AutoUpdaterSetupTests {
  typealias Rig = AutoUpdaterTests.Rig

  static func marker(_ r: Rig) -> String { r.home + "/auto-update/setup-finished.json" }

  static func pending(_ r: Rig) throws -> AutoUpdate.Pending {
    try JSONDecoder().decode(AutoUpdate.Pending.self, from: Data(contentsOf: URL(fileURLWithPath: r.home + "/auto-update/pending.json")))
  }

  /// The old app (setup unfinished, Main down) swaps; the Main questions are never asked.
  static func unfinishedSwap(
    _ r: Rig, asked: AutoUpdaterTests.Box<Int> = .init(0), more: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil
  ) throws -> AutoUpdater {
    try r.publish()
    r.setupDone.set(false)
    let u = r.updater(realSwap: true, hooks: { h in
      h.healthy = { [asked] in asked.edit { $0 += 1 }; return false }
      h.sdkMainUp = { [asked] in asked.edit { $0 += 1 }; return false }
      h.mainCanRestart = { [asked] in asked.edit { $0 += 1 }; return false }
      more?(&h)
    })
    r.driveToSwap(u)
    return u
  }

  // MARK: after the swap

  @Test func theGatesSkipMainWhenSetupNeverFinishedAndTheNewAppIsHealthyOnceItIsUpOnTheVersion() throws {
    let r = try Rig()
    let asked = AutoUpdaterTests.Box(0)
    _ = try Self.unfinishedSwap(r, asked: asked)
    #expect(r.spawns.get().count == 1, "it swapped with Main down: \(r.audit())")
    #expect(asked.get() == 0, "no Main question was asked")
    #expect(try Self.pending(r).setup_unfinished == true)
    #expect(!FileManager.default.fileExists(atPath: Self.marker(r)), "setup has not finished, so nothing is recorded")
    let next = r.runNewApp(healthy: false, hooks: { $0.setupDone = { false } })
    #expect(r.head() == r.b && !r.log().contains("--rollback"))
    #expect(r.healthAsked.get().isEmpty, "no Main proof is waited for")
    #expect(Set(r.mainRestarts.get()) == [r.b], "a running bridge is still restarted onto the release (a no-op when none runs): \(r.mainRestarts.get())")
    next.tick()
    #expect(r.posts.get().contains(AutoUpdate.updatedLine("1.5.0", restarted: false)), "\(r.posts.get())")
  }

  /// R1-1: setup finished between the prepare and the swap: the record still says unfinished, but this app knows better.
  @Test func aSetupThatFinishedBeforeTheSwapGetsTheNormalProofOnTheNewApp() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r)
    #expect(try Self.pending(r).setup_unfinished == true)
    r.setupDone.set(true)  // the owner finished setup while the swap ran: the new app sees the marker come
    _ = r.runNewApp(healthy: false)
    #expect(!r.healthAsked.get().isEmpty, "the normal proof was asked")
    #expect(!r.audit().contains("auto_update healthy") && r.log().contains("--rollback") && r.head() == r.a, "\(r.audit())")
  }

  /// R1-2 / R1-7: the record of an SDK Main on a Mac whose setup never finished. The helper's kickstart is Main's restart on the SDK: it is
  /// still asked for, without waiting for its proof, and the update is kept.
  @Test func anSdkRecordOfAnUnfinishedSetupStillRestartsTheHelperAndKeepsTheUpdate() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r, more: { $0.mainOnSdk = { true } })
    let p = try Self.pending(r)
    #expect(p.main_runtime == "sdk" && p.setup_unfinished == true)
    let helper = AutoUpdaterTests.Box<[String]>([])
    let next = r.runNewApp(
      healthy: false,
      hooks: { h in
        h.setupDone = { false }
        h.mainOnSdk = { true }
        h.restartHelperOnto = { [helper] head in helper.edit { $0.append(head) }; return .notNeeded }
      })
    #expect(Set(r.mainRestarts.get()) == [r.b], "the SDK helper kickstart (restartMainForUpdate) was asked for: \(r.mainRestarts.get())")
    #expect(Set(helper.get()) == [r.b], "and the helper restart")
    #expect(r.healthAsked.get().isEmpty && r.audit().contains("auto_update healthy version=1.5.0"), "\(r.audit())")
    #expect(r.head() == r.b && !r.log().contains("--rollback"))
    next.tick()
    #expect(r.posts.get().contains(AutoUpdate.updatedLine("1.5.0", restarted: false)))
  }

  /// A restart that said "not yet" is asked again soon, not at the next quiet look.
  @Test func aRestartThatSaidNotYetIsAskedAgainSoon() throws {
    let r = try Rig(); _ = try Self.unfinishedSwap(r); r.setupDone.set(true)
    let looks = AutoUpdaterTests.Box(0)
    let app = r.updater(
      version: "1.5.0", healthy: false, realSwap: true, options: { $0.restartRetryAfter = 0.05 }, hooks: { $0.restartWaiting = { true } })
    _ = waitUntil(timeout: 30, poll: 0.2) { looks.edit { $0 += 1 }; app.tick(); return !r.swapRunning }
    #expect(r.mainRestarts.get().count > looks.get() + 2, "asked again between the looks")
  }
}
