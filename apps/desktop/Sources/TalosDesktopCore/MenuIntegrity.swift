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
  private var level = 0
  private var lastRefusal: Date?
  private var stamps: [Date] = []
  private var logged = false

  public init(limit: Int = 20, window: TimeInterval = 10, maxWindow: TimeInterval = 300) {
    self.limit = limit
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
      logged = false
      return .go
    }
    lastRefusal = now
    if logged { return .stop }
    logged = true
    level += 1
    return .stopAndLog
  }
}

/// What happens between "the menu was changed" and "the menu is ours again": one check shortly after the first notification,
/// however many arrive; a repair when the check finds the menu replaced and the budget allows; and when the budget refuses,
/// exactly one more check at the moment the oldest install ages out, so a refused repair waits instead of being dropped. The
/// clock, the timer and the menu are handed in, so the rules are tested without AppKit and without waiting.
@MainActor
public final class MenuRepairScheduler {
  public var budget: MenuRepairBudget
  private let clock: () -> Date
  private let later: (TimeInterval, @escaping @MainActor () -> Void) -> Void
  private let isIntact: () -> Bool
  private let install: () -> Void
  private let refused: (_ limit: Int, _ window: TimeInterval) -> Void
  private var scheduled = false

  public init(
    budget: MenuRepairBudget = MenuRepairBudget(),
    clock: @escaping () -> Date,
    later: @escaping (TimeInterval, @escaping @MainActor () -> Void) -> Void,
    isIntact: @escaping () -> Bool,
    install: @escaping () -> Void,
    refused: @escaping (_ limit: Int, _ window: TimeInterval) -> Void
  ) {
    self.budget = budget
    self.clock = clock
    self.later = later
    self.isIntact = isIntact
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
    guard !isIntact() else { return }
    let now = clock()
    switch budget.request(at: now) {
    case .go: install()
    case .stopAndLog:
      refused(budget.limit, budget.window)
      repairSoon(after: budget.waitUntilAllowed(at: now) + 0.1)
    case .stop: repairSoon(after: budget.waitUntilAllowed(at: now) + 0.1)
    }
  }
}
