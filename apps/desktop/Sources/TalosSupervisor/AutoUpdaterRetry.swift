// Ported from t3code apps/desktop/src/updates/DesktopUpdates.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import Foundation
import TalosDesktopCore

/// A check can fire before the network is back, as right after a wake. It gets one retry before the owner is told (T3's `pollForUpdates`),
/// and a Mac that slept through releases checks when it wakes, not at the next interval (T3's `resume` poller).
extension AutoUpdater {
  /// How long after a failed automatic check its one retry comes.
  static let retryDelay = 120.0
  /// How long after a wake the check waits for the network.
  static let wakeDelay = 15.0

  /// The check that is due now is the retry: `phase` still waits for the time `retrySoon` set. A check in between, or a wake, moved it,
  /// and the next automatic check then has a retry of its own.
  var isRetry: Bool {
    guard let at = retryAt else { return false }
    return phase == .idle(next: at)
  }

  /// An automatic check met the network down for the first time: nothing is said, and it is made once more.
  func retrySoon() {
    let at = hooks.awake() + Self.retryDelay
    retryAt = at
    phase = .idle(next: at)
    audit("retry_soon")
  }

  /// `fetchCommit` really asks the network. An address it refuses fails the same way every time, so that is said at once, not retried.
  var mayFetchCommit: Bool { !HardenedGit.schemes(for: options.repoURL, allowLocal: options.allowLocalFeed).isEmpty }

  /// The network went after the server had answered (the release's code or its zip did not come): the status said so far is taken back too,
  /// since nothing is being fetched any more.
  func clearAndRetrySoon() {
    setStatus(.idle)
    retrySoon()
  }

  /// The Mac woke. The updater's clock stops in sleep (AutoUpdaterClock.swift), so the next check could be most of an hour away: it is made
  /// after `wakeDelay` instead, and never sooner. An update that is waiting or going in is left alone.
  public func wake() {
    let at = hooks.awake() + Self.wakeDelay
    queue.async {
      guard case .idle = self.phase else { return }
      self.phase = .idle(next: at)
    }
  }
}
