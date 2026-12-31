import Foundation
import TalosDesktopCore

/// Whether a feed check runs, kept apart from the status: a check can run with nothing shown (the timer's own check until the server answers,
/// AutoUpdaterRetry.swift; any check while the catch-up's Finish update offer stands, `feedKeepsOffer`).
extension AutoUpdater {
  enum CheckState { case free, checking, retired }

  /// A feed check is running now, whatever the status says. Any thread; it waits for nothing.
  public var isChecking: Bool { checkLock.withLock { checkState == .checking } }

  /// False: this updater was retired, and no check starts any more.
  func beginCheck() -> Bool {
    checkLock.withLock {
      guard checkState != .retired else { return false }
      checkState = .checking
      return true
    }
  }

  /// After the check's last status, so whoever sees it ended also sees how.
  func endCheck() { checkLock.withLock { checkState = .free } }

  /// Runs `work` on the updater's queue for a press of the owner's. From the press until it is done the updater is not free (`retireIfFree`):
  /// a retired one would drop the ask, and the window would go on saying "Getting Talos x".
  func ownerAsk(_ work: @escaping @Sendable () -> Void) {
    checkLock.withLock { ownerAsks += 1 }
    queue.async {
      work()
      self.checkLock.withLock { self.ownerAsks -= 1 }
    }
  }

  /// Before this updater is replaced by one for another Talos home: false while a check runs or one the owner asked for is queued, or an
  /// update is being fetched, waits or goes in. True: it starts no check from here on, so `stop()` on the main thread has no fetch or
  /// download to wait for.
  public func retireIfFree() -> Bool {
    checkLock.withLock {
      guard checkState != .checking, ownerAsks == 0 else { return false }
      let s = status
      guard !s.isBusy, s.pendingVersion == nil, s.allowClone == nil else { return false }
      checkState = .retired
      return true
    }
  }

  var isRetired: Bool { checkLock.withLock { checkState == .retired } }

  /// "Remove Talos from this Mac": waits for a check or download that runs, then starts nothing any more, and puts back a folder that was
  /// already on the new version. False: the new version is going in right now, and nothing was held. Blocks: call it off the main thread.
  public func holdForRemoval() -> Bool {
    let held = queue.sync { () -> Bool in
      if case .applying = phase { return false }
      switch phase {
      case .final(let ready, _, _, let ref):
        restore(ready, ref: ref)
        if ready.archive != nil { discardNext(ready.checkout) }
      case .waiting(let ready, _, _), .notice(let ready, _, _): if ready.archive != nil { discardNext(ready.checkout) }  // built early
      default: break
      }
      checkLock.withLock { checkState = .retired }
      return true
    }
    if held { stop() }
    return held
  }
}
