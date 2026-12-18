import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1873: an attempt that was put back (the app's own gate said no after the prepare) left the window on "Getting ready for Talos X" with a
/// spinner while nothing ran, and a busy window takes no new check. The status must say what is true. Fakes only (the rig's signed feed).
@Suite("Update: a postponed attempt says so, never a stale spinner", .serialized)
struct AutoUpdaterPostponedTests {
  typealias Rig = AutoUpdaterTests.Rig

  /// Healthy for the looks before the swap's last gate, then not: the prepare has run (status "Getting ready") when the gate says no.
  @Test func aGateThatFailsAfterThePrepareLeavesNoSpinnerBehind() throws {
    let r = try Rig()
    try r.publish()
    let asked = AutoUpdaterTests.Box(0)
    let u = r.updater(hooks: { h in
      h.healthy = { [asked] in
        asked.edit { $0 += 1 }
        return asked.get() < 3  // the look before the notice, the prepare's own, then the one right before the swap
      }
    })
    var sawPreparing = false
    for _ in 0..<40 where !r.audit().contains("postponed") {
      u.tick()
      if case .preparing = u.status { sawPreparing = true }
      r.clock.edit { $0 += 30 }
    }
    #expect(sawPreparing && r.audit().contains("auto_update restore"), "the prepare ran and was put back: \(r.audit())")
    #expect(r.spawns.get().isEmpty && r.head() == r.a)
    #expect(!u.status.isBusy, "no spinner for work that is not running: \(u.status)")
    guard case .postponed(let v, let why) = u.status else { Issue.record("status was \(u.status)"); return }
    #expect(v == "1.5.0" && why == AutoUpdate.postponedWhy(notHealthy: true))
    #expect(u.status.allowsNewCheck(updatesOn: true) == false, "an update waits: the window offers Update now, not a second check")
    #expect(AboutCopy.offersUpdateNow(u.status))
  }

  /// A gate that fails before anything moved says the same, in the plain words.
  @Test func aGateThatFailsBeforeAnythingMovesSaysPostponedWithItsReason() throws {
    let r = try Rig()
    try r.publish()
    r.mainCanRestart.set(false)
    let u = r.updater()
    for _ in 0..<12 {
      u.tick()
      r.clock.edit { $0 += 30 }
    }
    #expect(u.status == .postponed(version: "1.5.0", why: AutoUpdate.postponedWhy(notHealthy: false)), "\(u.status)")
  }

  @Test func theWindowWordsNameTheVersionAndTheReasonAndOfferNoSpinner() {
    let s = UpdateStatus.postponed(version: "0.1.34", why: AutoUpdate.postponedWhy(notHealthy: true))
    let w = s.words
    #expect(w.headline == "Update to Talos 0.1.34 is waiting")
    #expect(w.detail.contains("Your agent isn\u{2019}t running normally."))
    #expect(!s.isBusy && s.pendingVersion == "0.1.34")
    #expect(MacWords.forbiddenWords(in: w.headline + " " + w.detail).isEmpty)
  }
}
