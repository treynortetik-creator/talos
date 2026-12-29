import Foundation
import Testing

@testable import TalosDesktopCore

/// A clock and a timer that only move when the test says so.
@MainActor
final class FakeMenuWorld {
  var now = Date(timeIntervalSince1970: 11_000_000)
  var timers: [(due: Date, run: @MainActor () -> Void)] = []
  var intact = true
  /// A top-menu title is being held open by the owner.
  var tracking = false
  var installs = 0
  var scheduler: MenuRepairScheduler!

  init(budget: MenuRepairBudget) {
    scheduler = MenuRepairScheduler(
      budget: budget, clock: { [unowned self] in now },
      later: { [unowned self] delay, run in timers.append((now.addingTimeInterval(delay), run)) },
      isIntact: { [unowned self] in intact },
      isTracking: { [unowned self] in tracking },
      install: { [unowned self] in
        installs += 1
        intact = true
      },
      refused: { _, _ in })
  }

  /// SwiftUI replaces the menu and a notification asks for a repair.
  func swap() { intact = false; scheduler.repairSoon() }

  func advance(_ seconds: TimeInterval) {
    let target = now.addingTimeInterval(seconds)
    while let next = timers.filter({ $0.due <= target }).min(by: { $0.due < $1.due }) {
      timers.removeAll { $0.due == next.due }
      now = max(now, next.due)
      next.run()
    }
    now = target
  }
}

@MainActor
@Suite("Repairs are scheduled, refused, retried and backed off")
struct MenuRepairSchedulerTests {
  // #1866: Edit, View and Help did not open. AppKit changes those three menus at the moment they open; every notification asked
  // for a repair, and a repair assigns a new NSApp.mainMenu, which ends the tracking that had just begun.
  @Test func aMenuThatIsOpenIsNeverReplacedAndIsRepairedOnceItCloses() {
    let w = FakeMenuWorld(budget: MenuRepairBudget(limit: 2, window: 10))
    w.tracking = true
    w.swap()
    w.advance(0.1)
    #expect(w.installs == 0, "an open menu is not swapped under the owner's hand")
    w.advance(30)
    #expect(w.installs == 0 && w.timers.isEmpty, "and nothing polls or retries while it is open")
    w.tracking = false
    w.scheduler.repairSoon()  // the end-of-tracking notification
    w.advance(0.1)
    #expect(w.installs == 1 && w.intact, "closed: the menu is put right")
  }
}
