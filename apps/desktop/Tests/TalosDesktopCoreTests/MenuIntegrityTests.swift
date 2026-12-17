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

  @Test func appKitsOwnItemsInWindowAndEditStillCountAsIntact() {
    #expect(MenuIntegrity.holds(want, want))
    #expect(MenuIntegrity.holds(appKitTouched(), want))
  }

  @Test func anItemInsertedAtTheTopOfHelpStillCountsAsIntact() {
    var have = want
    have[3].insert("Search||0|other", at: 1)
    #expect(MenuIntegrity.holds(have, want))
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

  @Test func aMissingOrExtraTopMenuIsNotIntact() {
    #expect(!MenuIntegrity.holds(Array(want.dropLast()), want))
    #expect(!MenuIntegrity.holds(want + [["# View"]], want))
    #expect(!MenuIntegrity.holds([], want))
    #expect(!MenuIntegrity.holds(want.reversed(), want))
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

  @Test func theOldAppendOnlyCheckLoopedAndTheNewOneDoesNot() {
    func oldHolds(_ have: [[String]], _ want: [[String]]) -> Bool {
      have.count == want.count && zip(have, want).allSatisfy { $0.starts(with: $1) }
    }
    #expect(!oldHolds(appKitTouched(), want), "this is the disagreement that spun")
    #expect(repairs(passes: 50, check: oldHolds, budgeted: false, start: appKitTouched()).installs == 50)
    #expect(repairs(passes: 50, check: MenuIntegrity.holds, budgeted: false, start: appKitTouched()).settledAt == 0)
  }

  @Test func evenWithAChecksThatNeverAgreesTheInstallsStopAtTheBudget() {
    let never: ([[String]], [[String]]) -> Bool = { _, _ in false }
    let r = repairs(passes: 500, check: never, budgeted: true)
    #expect(r.installs == 3, "500 notifications in 25 seconds, three rebuilds")
  }
}

@Suite("The reinstall budget")
struct MenuRepairBudgetTests {
  let t0 = Date(timeIntervalSince1970: 5_000_000)

  @Test func threeInAMinuteThenStopWithOneLogLine() {
    var b = MenuRepairBudget(limit: 3, window: 60)
    #expect(b.request(at: t0) == .go)
    #expect(b.request(at: t0 + 1) == .go)
    #expect(b.request(at: t0 + 2) == .go)
    #expect(b.request(at: t0 + 3) == .stopAndLog)
    #expect(b.request(at: t0 + 4) == .stop)
    #expect(b.request(at: t0 + 59) == .stop)
  }

  @Test func repairsResumeOnceTheWindowPasses() {
    var b = MenuRepairBudget(limit: 3, window: 60, heldGap: .infinity)
    for i in 0..<3 { _ = b.request(at: t0 + Double(i)) }
    #expect(b.request(at: t0 + 10) == .stopAndLog)
    #expect(b.request(at: t0 + 61) == .stop, "the refused burst doubled the window to 120")
    #expect(b.request(at: t0 + 121) == .go, "the first stamp aged out of the doubled window")
  }

  @Test func aClockThatJumpsBackDoesNotLockRepairsOut() {
    var b = MenuRepairBudget(limit: 3, window: 60)
    for i in 0..<3 { _ = b.request(at: t0 + 3600 + Double(i)) }
    #expect(b.request(at: t0) == .go, "the stamps are in the future now; they are dropped")
  }
}

@Suite("The shipped reinstall budget is a loop breaker, not a quota")
struct MenuRepairShippedBudgetTests {
  let t0 = Date(timeIntervalSince1970: 9_000_000)

  /// Opening and closing Settings, About and Quick compose: a swap every half second for ten seconds (#1745).
  @Test func aBusyWindowSessionIsNeverRefused() {
    var b = MenuRepairBudget()
    for i in 0..<20 { #expect(b.request(at: t0 + Double(i) * 0.5) == .go, "swap \(i + 1) was refused") }
  }

  @Test func aRunawayLoopIsStoppedAndWaitsAtMostTwentySeconds() {
    var b = MenuRepairBudget()
    var go = 0
    for i in 0..<200 where b.request(at: t0 + Double(i) * 0.05) == .go { go += 1 }  // 20 a second for ten seconds
    #expect(go <= 21, "the loop is cut off")
    #expect(b.waitUntilAllowed(at: t0 + 9.95) <= 20, "the first refused burst doubles the window to 20")
  }
}

@Suite("A refused repair waits instead of being dropped")
struct MenuRepairWaitTests {
  let t0 = Date(timeIntervalSince1970: 7_000_000)

  @Test func theWaitIsUntilTheOldestInstallAgesOut() {
    var b = MenuRepairBudget(limit: 3, window: 60, heldGap: .infinity)
    #expect(b.waitUntilAllowed(at: t0) == 0)
    for i in 0..<3 { _ = b.request(at: t0 + Double(i) * 10) }
    #expect(b.request(at: t0 + 25) != .go)
    let wait = b.waitUntilAllowed(at: t0 + 25)
    #expect(wait == 95, "the refusal doubled the window to 120; the first install was at t0 and ages out at t0+120")
    #expect(b.request(at: t0 + 25 + wait) == .go, "the retry scheduled for then is allowed")
  }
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

  @Test func refusalsAreNotSpentWhileAMenuIsOpen() {
    let w = FakeMenuWorld(budget: MenuRepairBudget(limit: 2, window: 10))
    w.tracking = true
    for _ in 0..<10 { w.swap(); w.advance(0.1) }
    #expect(w.refusals.isEmpty && w.installs == 0)
  }

  @Test func manyNotificationsMakeOneCheck() {
    let w = FakeMenuWorld(budget: MenuRepairBudget(limit: 2, window: 10))
    for _ in 0..<10 { w.swap() }
    #expect(w.timers.count == 1)
  }

  @Test func aRefusalSchedulesExactlyOneCheckAndThatCheckReinstalls() {
    let w = FakeMenuWorld(budget: MenuRepairBudget(limit: 2, window: 10))
    for _ in 0..<3 { w.swap(); w.advance(0.1) }
    #expect(w.installs == 2, "the third swap in a burst is refused")
    #expect(w.refusals.count == 1)
    #expect(w.timers.count == 1, "one check is waiting for the oldest install to age out")
    for _ in 0..<5 { w.swap() }  // more notifications while refused
    #expect(w.timers.count == 1, "still one")
    w.advance(5)
    #expect(w.installs == 2 && !w.intact, "not yet allowed")
    w.advance(30)
    #expect(w.installs == 3 && w.intact, "the retry put the menu right with no further notification")
  }

  @Test func aFightBacksOffAndAQuietWindowResetsIt() {
    let w = FakeMenuWorld(budget: MenuRepairBudget())
    w.fights = true  // another menu owner swaps it back after every install
    w.swap()
    w.advance(600)
    #expect(w.installs < 120, "a flat 20 in 10 s would be about 1200 here; got \(w.installs)")
    #expect(w.refusals.count >= 3)
    #expect(w.refusals.map(\.window) == w.refusals.map(\.window).sorted(), "the window only grows during a fight")
    #expect(w.refusals.last!.window > 40 && w.refusals.last!.window <= 300, "it grew, and is capped")
    // The fight stops. One full window with no refusal and the budget is back to the first burst.
    w.fights = false
    w.advance(700)
    w.swap()
    w.advance(0.1)
    #expect(w.scheduler.budget.window == 10)
  }
}

@Suite("The refused-burst back-off")
struct MenuRepairBackoffTests {
  let t0 = Date(timeIntervalSince1970: 12_000_000)

  @Test func eachRefusedBurstDoublesTheWindowUpToTheCap() {
    var b = MenuRepairBudget(limit: 2, window: 10, maxWindow: 50)
    #expect(b.window == 10)
    _ = b.request(at: t0); _ = b.request(at: t0 + 1)
    #expect(b.request(at: t0 + 2) == .stopAndLog)
    #expect(b.window == 20)
    #expect(b.request(at: t0 + 3) == .stop, "the same burst does not double it again")
    #expect(b.window == 20)
    #expect(b.request(at: t0 + 20) == .go, "the oldest install aged out of the doubled window")
    #expect(b.request(at: t0 + 20.5) == .stopAndLog)
    #expect(b.window == 40)
    var widest: TimeInterval = 0
    for i in 0..<20_000 {
      _ = b.request(at: t0 + 21 + Double(i) * 0.05)
      widest = max(widest, b.window)
    }
    #expect(widest == 50, "capped at maxWindow")
  }

  @Test func aFullWindowWithoutRefusalResetsTheBackoff() {
    var b = MenuRepairBudget(limit: 2, window: 10)
    _ = b.request(at: t0); _ = b.request(at: t0 + 1)
    _ = b.request(at: t0 + 2)
    #expect(b.window == 20)
    #expect(b.request(at: t0 + 2 + 100) == .go)
    #expect(b.window == 10)
  }

  @Test func theShippedBudgetStopsAFightToAFewFlickersAMinute() {
    var b = MenuRepairBudget()
    var goes = 0
    // A fight: a swap every 0.05 s for ten minutes.
    for i in 0..<12_000 where b.request(at: t0 + Double(i) * 0.05) == .go { goes += 1 }
    #expect(goes < 120, "was about 1200 with a flat 20 in 10 s; got \(goes)")
  }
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

  @Test func aTightFightIsStillCutOffAndASlowResetAfterItIsRepaired() {
    let w = FakeMenuWorld(budget: MenuRepairBudget())
    w.fights = true
    w.swap()
    w.advance(120)
    #expect(w.installs < 100, "a flat 20 in 10 s would be 240 here; got \(w.installs)")
    #expect(!w.refusals.isEmpty)
    w.fights = false
    w.advance(30)
    w.swap()
    w.advance(0.5)
    #expect(w.intact, "once the other owner stops, the next reset is repaired")
  }

  @Test func aResetEveryThreeAndAHalfSecondsAfterANoisyStartIsRepairedEachTime() {
    let w = FakeMenuWorld(budget: MenuRepairBudget())
    for _ in 0..<300 { w.swap(); w.advance(0.3) }  // start-up storm: the back-off climbs
    w.advance(310)  // the storm is over and the last refused repair has been retried
    for i in 0..<60 {
      w.swap()
      w.advance(0.5)
      #expect(w.intact, "reset \(i + 1)")
      w.advance(3)
    }
  }

  /// The 2 s poll is the only thing that sees this swap: it comes exactly one poll period after each install. It is a fight,
  /// not a run of held repairs, so `heldGap` must be longer than the poll period.
  @Test func aSwapSeenOnlyByThePollTwoSecondsAfterEachInstallIsStillCutOff() {
    // A small limit: the shipped 20 in 10 s is never reached by a swap every 2 s, which is only 0.5 rebuilds a second.
    let w = FakeMenuWorld(budget: MenuRepairBudget(limit: 4, window: 10))
    w.fights = true
    w.fightDelay = AppMenuPoll.period
    w.swap()
    w.advance(600)
    #expect(w.installs < 150, "unbroken that is 300 installs in 10 minutes; got \(w.installs)")
    #expect(!w.refusals.isEmpty)
  }
}

// #1866: which menus count as open, and how a lost end notification stops counting.
@MainActor
@Suite("The menu tracking state")
struct MenuTrackingStateTests {
  final class Clock { var now = Date(timeIntervalSince1970: 12_000_000) }

  @Test func aNestedSubmenuEndingDoesNotCloseTheOuterMenu() {
    let c = Clock()
    let s = MenuTrackingState(clock: { c.now })
    let barObj = NSObject(), subObj = NSObject()
    let bar = ObjectIdentifier(barObj), sub = ObjectIdentifier(subObj)
    defer { withExtendedLifetime((barObj, subObj)) {} }
    s.began(bar)
    s.began(sub)
    s.ended(sub)
    #expect(s.isTracking, "the menu bar is still open")
    s.ended(bar)
    #expect(!s.isTracking)
  }

  @Test func aMissedEndStopsCountingAfterTheLimit() {
    let c = Clock()
    let s = MenuTrackingState(clock: { c.now }, limit: 30)
    s.began(ObjectIdentifier(NSObject()))
    c.now.addTimeInterval(29)
    #expect(s.isTracking)
    c.now.addTimeInterval(2)
    #expect(!s.isTracking, "no end ever came: repairs must not wait for ever")
  }

  @Test func resetClosesEverything() {
    let c = Clock()
    let s = MenuTrackingState(clock: { c.now })
    s.began(ObjectIdentifier(NSObject()))
    s.reset()
    #expect(!s.isTracking)
  }

  // The whole chain without AppKit: begin, AppKit inserts items (a swap), the poll keeps asking; no install until the end.
  @Test func noReinstallWhileTrackingAndOneAfterEnd() {
    let c = Clock()
    let s = MenuTrackingState(clock: { c.now })
    var installs = 0
    var intact = true
    var timers: [@MainActor () -> Void] = []
    let sched = MenuRepairScheduler(
      clock: { c.now }, later: { _, run in timers.append(run) }, isIntact: { intact }, isTracking: { s.isTracking },
      install: { installs += 1; intact = true }, refused: { _, _ in })
    let barObj = NSObject()
    defer { withExtendedLifetime(barObj) {} }
    let bar = ObjectIdentifier(barObj)
    s.began(bar)
    intact = false  // AppKit added items to Edit as it opened
    for _ in 0..<5 {
      sched.repairSoon()
      let run = timers; timers = []
      run.forEach { $0() }
    }
    #expect(installs == 0)
    s.ended(bar)
    sched.repairSoon()
    timers.forEach { $0() }
    #expect(installs == 1)
  }
}
