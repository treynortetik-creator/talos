import Foundation
import Testing

@testable import TalosDesktopCore

// The top menu rebuilt itself in a loop while the terminal window was open (2026-11-02). Measured with the real AppMenu in a
// scratch run: once a window exists AppKit inserts "Close All" into the MIDDLE of Window, after Close, so a check that only
// tolerated appended items saw a replaced menu, reinstalled, and AppKit inserted it again.

@Suite("The top menu is only rebuilt when it was really replaced")
struct MenuIntegrityTests {
  // Signatures as AppMenu.signature produced them in that run.
  let want: [[String]] = [
    ["# Talos", "About Talos|a|0|menu", "-", "Settings\u{2026}|,|1048576|menu", "-", "Quit Talos|q|1048576|app"],
    ["# Edit", "Undo|z|1048576|chain", "-", "Cut|x|1048576|chain", "Paste|v|1048576|chain"],
    [
      "# Window", "Close|w|1048576|chain", "Minimize|m|1048576|chain", "-", "Show Talos|t|1048576|menu",
      "Terminals…|k|1048576|menu", "Permissions\u{2026}||0|menu",
    ],
    ["# Help", "Talos Help||0|menu", "Report a problem||0|menu"],
  ]

  /// What AppKit does to it, as measured.
  func appKitTouched() -> [[String]] {
    var have = want
    have[1] += ["-", "Start Dictation\u{2026}||0|other", "Emoji & Symbols|e|0|other"]  // Edit: appended
    have[2].insert("Close All|w|1572864|app", at: 2)  // Window: inserted after Close
    have[2] += ["-", "Probe terminal||0|other"]  // Window: the list of windows, appended
    have[3].append("Search||0|other")
    return have
  }

  @Test func aReplacedMenuIsNotIntact() {
    var swiftUI = appKitTouched()
    swiftUI[0] = ["# Talos", "About Talos|a|0|menu", "Quit Talos|q|1048576|app"]  // Settings gone
    #expect(!MenuIntegrity.holds(swiftUI, want))
    var emptied = appKitTouched()
    emptied[3] = ["# Help"]
    #expect(!MenuIntegrity.holds(emptied, want))
    var reordered = want
    reordered[2].swapAt(1, 2)
    #expect(!MenuIntegrity.holds(reordered, want))
    var retargeted = want
    retargeted[0][3] = "Settings\u{2026}|,|1048576|other"  // same title, someone else answers
    #expect(!MenuIntegrity.holds(retargeted, want))
  }

  /// A stand-in for the app: installing builds `want` and AppKit then touches it, the way it did on the Mac. Each pass is
  /// what one notification-driven repair does.
  func repairs(passes: Int, check: ([[String]], [[String]]) -> Bool, budgeted: Bool, start: [[String]]? = nil) -> (installs: Int, settledAt: Int?) {
    var current = start ?? want
    var installs = 0
    var budget = MenuRepairBudget(limit: 3, window: 60)
    let t0 = Date(timeIntervalSince1970: 1_000)
    for pass in 0..<passes {
      if check(current, want) { return (installs, pass) }
      if budgeted, budget.request(at: t0.addingTimeInterval(Double(pass) * 0.05)) != .go { continue }
      installs += 1
      current = appKitTouched()
    }
    return (installs, nil)
  }

  @Test func repeatedRepairsOfAHealthyMenuSettleWithNoInstall() {
    let r = repairs(passes: 50, check: MenuIntegrity.holds, budgeted: false)
    #expect(r.installs == 0 && r.settledAt == 0)
  }

}

@Suite("The reinstall budget")
struct MenuRepairBudgetTests {
  let t0 = Date(timeIntervalSince1970: 5_000_000)

}

@Suite("The shipped reinstall budget is a loop breaker, not a quota")
struct MenuRepairShippedBudgetTests {
  let t0 = Date(timeIntervalSince1970: 9_000_000)

}

@Suite("A refused repair waits instead of being dropped")
struct MenuRepairWaitTests {
  let t0 = Date(timeIntervalSince1970: 7_000_000)

}

/// A clock and a timer that only move when the test says so.
@MainActor
final class FakeMenuWorld {
  var now = Date(timeIntervalSince1970: 11_000_000)
  var timers: [(due: Date, run: @MainActor () -> Void)] = []
  var intact = true
  /// A top-menu title is being held open by the owner.
  var tracking = false
  var fights = false
  /// How long the other menu owner waits before swapping back after an install (0: at once).
  var fightDelay: TimeInterval = 0
  var installs = 0
  var refusals: [(limit: Int, window: TimeInterval)] = []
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
        if fights {
          if fightDelay == 0 { swap() } else { timers.append((now.addingTimeInterval(fightDelay), { [unowned self] in swap() })) }
        }
      },
      refused: { [unowned self] l, w in refusals.append((l, w)) })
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
  @Test func aReplacedMenuIsRepairedAfterTheShortDelayAndAHealthyOneIsLeftAlone() {
    let w = FakeMenuWorld(budget: MenuRepairBudget(limit: 2, window: 10))
    w.scheduler.repairSoon()
    w.advance(1)
    #expect(w.installs == 0, "nothing was wrong")
    w.swap()
    w.advance(0.01)
    #expect(w.installs == 0, "not before the short delay: SwiftUI is still rewriting")
    w.advance(0.1)
    #expect(w.installs == 1)
  }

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

@Suite("The refused-burst back-off")
struct MenuRepairBackoffTests {
  let t0 = Date(timeIntervalSince1970: 12_000_000)

}

@MainActor
@Suite("Slow, spaced stock-menu resets are always repaired (#1745, 0.1.33)")
struct MenuFieldWindowTests {
  /// What the e2e round showed: the menu is stock for a minute at a time after a relaunch. A noisy start (SwiftUI swaps the
  /// menu on every window and scene change) pushes the back-off up; the resets that follow are slow and few, and each one
  /// must still be put right within a moment instead of waiting out a long window that the start-up burst earned.
  @Test func twoMinutesOfRepeatedStockResetsLeaveTheTalosMenuUpAfterEveryRepair() {
    let w = FakeMenuWorld(budget: MenuRepairBudget())
    var elapsed = 0.0
    // The first 25 s: a reset every 0.3 s while windows open.
    while elapsed < 25 { w.swap(); w.advance(0.3); elapsed += 0.3 }
    // Then a reset every 4 s for the rest of the 2 minutes; sampled 0.5 s after each one, and just before the next.
    var samples = 0
    var missed: [Double] = []
    while elapsed < 120 {
      w.swap()
      w.advance(0.5)
      elapsed += 0.5
      samples += 1
      if !w.intact { missed.append(elapsed) }
      w.advance(3.5)
      elapsed += 3.5
    }
    #expect(missed.isEmpty, "stock menu still up \(missed.count) of \(samples) samples after a repair, first at \(missed.first ?? 0) s")
    #expect(w.intact, "the Talos menu is up at the end")
  }

}

@Suite("The App scene behind the menu is not rebuilt by every publish")
struct MenuSceneSourceTests {
  static func source(_ file: String, _ here: String = #filePath) throws -> String {
    try String(
      contentsOf: URL(fileURLWithPath: here).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("Sources/TalosDesktop/\(file)"), encoding: .utf8)
  }

}

@MainActor
@Suite("LazyOnce makes its value on first use and only once")
struct LazyOnceTests {
  final class Thing {}

}

// #1866: which menus count as open, and how a lost end notification stops counting.
@MainActor
@Suite("The menu tracking state")
struct MenuTrackingStateTests {
  final class Clock { var now = Date(timeIntervalSince1970: 12_000_000) }

  final class Node {
    let parent: Node?
    init(_ parent: Node? = nil) { self.parent = parent }
  }

}
