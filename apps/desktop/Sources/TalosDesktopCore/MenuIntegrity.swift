import Foundation

/// Decides whether the Mac's top menu still holds the items Talos built, and how often it may be rebuilt. Pure data, so the
/// rules are tested without AppKit.
public enum MenuIntegrity {
  /// `have` still holds every item of `want`. A signature is one array per top-level menu: the title first (`# Window`),
  /// then one entry per item. AppKit adds its own items to a menu it manages and puts them anywhere: Writing Tools,
  /// Dictation and Emoji at the end of Edit, Close All in the middle of Window once a window exists, window names at the
  /// end. So every wanted item must be present and in order, with anything extra allowed between them. A menu that SwiftUI
  /// rebuilt has lost items of ours and fails. The top-level menus must match one for one by title, so a missing or extra
  /// top menu is still a replacement.
  public static func holds(_ have: [[String]], _ want: [[String]]) -> Bool {
    guard have.count == want.count else { return false }
    return zip(have, want).allSatisfy { isSubsequence($1, of: $0) && $0.first == $1.first }
  }

  private static func isSubsequence(_ small: [String], of big: [String]) -> Bool {
    var i = big.startIndex
    for s in small {
      guard let hit = big[i...].firstIndex(of: s) else { return false }
      i = big.index(after: hit)
    }
    return true
  }
}

/// How often `AppMenu` looks at the menu on its own, for a swap that posts no notification.
public enum AppMenuPoll { public static let period: TimeInterval = 2 }

/// A ceiling on how often the menu may be reinstalled, so two things that disagree about what the menu should look like can
/// never turn into a loop that makes the menu bar flicker. Installs are counted in a sliding window. It is a loop breaker, not
/// a quota: SwiftUI swaps the menu on every window it opens or closes, so a few minutes of the owner using Settings, About and
/// Quick compose is well over three swaps, and a limit of three a minute left the stock menus up (#1745). The first burst of
/// `limit` installs in `baseWindow` seconds is allowed. Every time a burst is refused the window doubles (up to `maxWindow`),
/// so a real fight with another menu owner slows to a few flickers a minute instead of a burst every ten seconds; after one
/// full window with no refusal and little activity the window is back to `baseWindow`.
public struct MenuRepairBudget: Sendable {
  public enum Verdict: Equatable, Sendable {
    case go
    /// Over the limit and this is the first refusal in this burst: the caller logs once.
    case stopAndLog
    /// Over the limit and already logged.
    case stop
  }

  public let limit: Int
  public let baseWindow: TimeInterval
  public let maxWindow: TimeInterval
  /// A repair that was still standing this long before the next reset "held": that reset is a new, independent one, not
  /// another round of a fight, so it is always allowed and wipes the back-off. Only a tight fight (the menu swapped back
  /// within this time of every repair) is counted. It is longer than `AppMenuPoll.period` on purpose: a swap that only the poll
  /// sees arrives one period after the repair, and that is a fight, not a held repair. Before this, a noisy start-up pushed the window up to five minutes and
  /// the slow resets that followed used up the count and left the stock menus up for a minute at a time (#1745).
  public let heldGap: TimeInterval
  private var level = 0
  private var lastInstall: Date?
  private var refusedSinceInstall = false
  private var lastRefusal: Date?
  private var stamps: [Date] = []
  private var logged = false

  public init(limit: Int = 20, window: TimeInterval = 10, maxWindow: TimeInterval = 300, heldGap: TimeInterval = AppMenuPoll.period + 1) {
    self.limit = limit
    self.heldGap = heldGap
    self.baseWindow = window
    self.maxWindow = max(window, maxWindow)
  }

  /// The window in force now: `baseWindow` doubled once per refused burst, never over `maxWindow`.
  public var window: TimeInterval { min(maxWindow, baseWindow * pow(2, Double(level))) }

  /// Seconds until the oldest counted install ages out and one more is allowed; 0 when one is allowed now.
  public func waitUntilAllowed(at now: Date) -> TimeInterval {
    let live = stamps.filter { $0 <= now && now.timeIntervalSince($0) < window }
    guard live.count >= limit, let oldest = live.min() else { return 0 }
    return max(0, window - now.timeIntervalSince(oldest))
  }

  public mutating func request(at now: Date) -> Verdict {
    // A clock that jumped back must not keep old stamps alive forever: drop anything in the future too.
    if let last = lastInstall, now >= last, !refusedSinceInstall, now.timeIntervalSince(last) >= heldGap {
      stamps.removeAll()
      level = 0
      lastRefusal = nil
    }
    let w = window
    stamps.removeAll { $0 > now || now.timeIntervalSince($0) >= w }
    // The fight is over after a full window with no refusal AND no spinning: a loop that is refused, waits out the window and
    // then spends the whole budget again has had no refusal for a window too, but it is still a loop.
    if let last = lastRefusal, now < last || (now.timeIntervalSince(last) >= w && stamps.count < max(1, limit / 2)) {
      level = 0
      lastRefusal = nil
    }
    if stamps.count < limit {
      stamps.append(now)
      lastInstall = now
      refusedSinceInstall = false
      logged = false
      return .go
    }
    lastRefusal = now
    refusedSinceInstall = true
    if logged { return .stop }
    logged = true
    level += 1
    return .stopAndLog
  }
}

/// Which top menus the owner is holding open. AppKit posts begin and end for every menu of the app, but only one that hangs under
/// the top menu counts: the menu under the Talos head, a context menu or a pop-up is not ended by a new `NSApp.mainMenu`.
/// Menus are counted by identity, not by one flag (an inner end must not look like the outer one). A missed end must not freeze
/// repairs: each menu counts for at most `limit` from its own begin, whatever other menus do meanwhile. `reset` (the app lost
/// focus) closes everything. The clock is handed in so the rules are tested without AppKit.
@MainActor
public final class MenuTrackingState {
  public static let defaultLimit: TimeInterval = 30
  private let clock: () -> Date
  private let limit: TimeInterval
  private var open: [ObjectIdentifier: Date] = [:]

  public init(clock: @escaping () -> Date, limit: TimeInterval = MenuTrackingState.defaultLimit) {
    self.clock = clock
    self.limit = limit
  }

  /// `menu` began tracking. It is counted only when it is `main` (the top menu) or `parent` leads from it to `main`.
  public func began<M: AnyObject>(_ menu: M, under main: M?, parent: (M) -> M?) {
    var up: M? = menu
    while let m = up {
      if m === main { return began(ObjectIdentifier(menu)) }
      up = parent(m)
    }
  }

  public func began(_ menu: ObjectIdentifier) {
    open[menu] = clock()
  }

  public func ended(_ menu: ObjectIdentifier) {
    open[menu] = nil
  }

  public func reset() {
    open.removeAll()
  }

  public var isTracking: Bool {
    let now = clock()
    // either direction: a clock set back must not keep a lost end alive
    open = open.filter { abs(now.timeIntervalSince($0.value)) < limit }
    return !open.isEmpty
  }
}

/// What happens between "the menu was changed" and "the menu is ours again": one check shortly after the first notification,
/// however many arrive; a repair when the check finds the menu replaced and the budget allows; and when the budget refuses,
/// exactly one more check, so a refused repair waits instead of being dropped.
///
/// The budget alone can leave the plain menu up for minutes after a storm has ended, because its back-off is earned by the
/// storm. So a refused repair is looked at again `settle` seconds after our last install, and then repaired whatever the budget
/// says. That happens at most `settleLooks` times in a row; the count starts again only when the menu is found whole at least
/// `heldGap` after an install (a repair that held). A fight that never ends therefore gets `settleLooks` extra repairs and
/// then rests on the budget alone. A check does nothing while a top menu is open. The clock, the timer and the menu are handed
/// in, so the rules are tested without AppKit and without waiting.
@MainActor
public final class MenuRepairScheduler {
  public var budget: MenuRepairBudget
  private let clock: () -> Date
  private let later: (TimeInterval, @escaping @MainActor () -> Void) -> Void
  private let isIntact: () -> Bool
  private let isTracking: () -> Bool
  private let install: () -> Void
  private let refused: (_ limit: Int, _ window: TimeInterval) -> Void
  private var scheduled = false
  public static let settle: TimeInterval = 6
  public static let settleLooks = 6
  private var looksUsed = 0
  private var lastInstall: Date?
  /// How many repairs the settle rule made against the budget's refusal, in all (a test reads it; it is never reset).
  public private(set) var settleRepairs = 0

  public init(
    budget: MenuRepairBudget = MenuRepairBudget(),
    clock: @escaping () -> Date,
    later: @escaping (TimeInterval, @escaping @MainActor () -> Void) -> Void,
    isIntact: @escaping () -> Bool,
    isTracking: @escaping () -> Bool = { false },
    install: @escaping () -> Void,
    refused: @escaping (_ limit: Int, _ window: TimeInterval) -> Void
  ) {
    self.budget = budget
    self.clock = clock
    self.later = later
    self.isIntact = isIntact
    self.isTracking = isTracking
    self.install = install
    self.refused = refused
  }

  /// One check a moment later, however many notifications arrived: SwiftUI finishes its rewrite before we look.
  public func repairSoon(after delay: TimeInterval = 0.05) {
    guard !scheduled else { return }
    scheduled = true
    later(delay) { [self] in check() }
  }

  private func check() {
    scheduled = false
    // A menu title is open: AppKit edits Edit, View and Help as they open, and a new `NSApp.mainMenu` would end the owner's click
    // (#1866). Do nothing and schedule nothing; the end of tracking calls `repairSoon` again.
    guard !isTracking() else { return }
    let now = clock()
    guard !isIntact() else {
      // our repair has stood for longer than a fight lasts: the settle looks are all there again
      if let last = lastInstall, now.timeIntervalSince(last) >= budget.heldGap { looksUsed = 0 }
      return
    }
    switch budget.request(at: now) {
    case .go: repair(at: now)
    case .stopAndLog:
      refused(budget.limit, budget.window)
      wait(from: now)
    case .stop: wait(from: now)
    }
  }

  private func repair(at now: Date) {
    lastInstall = now
    install()
  }

  /// The budget said no. Look again when it allows one, or sooner (`settle` after our last install) while settle looks are left.
  private func wait(from now: Date) {
    var delay = budget.waitUntilAllowed(at: now) + 0.1
    if looksUsed < Self.settleLooks, let last = lastInstall {
      let left = Self.settle - now.timeIntervalSince(last)
      if left <= 0 {
        looksUsed += 1
        settleRepairs += 1
        return repair(at: now)
      }
      delay = min(delay, left + 0.1)
    }
    repairSoon(after: delay)
  }
}
