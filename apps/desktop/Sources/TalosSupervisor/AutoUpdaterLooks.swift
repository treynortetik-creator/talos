import Foundation
import TalosDesktopCore

/// The looks that come sooner than `quietPoll`, where a person is waiting and nothing is left to wait for: the last look of an Update now once its
/// prepare is done, and the new app's looks until its update has settled. The automatic path before the swap keeps `quietPoll`.
extension AutoUpdater {
  /// The updater's own first look after a launch.
  static let firstLookAfter: Double = 5
  /// Two good looks further apart than this do not belong to one healthy stretch.
  static let healthyGap: Double = 6

  /// An Update now has moved the checkout: its last look comes after `finalLookEvery` instead of up to `quietPoll`. It is the same look with the
  /// same reasons to stop. One that anything stopped before (`forcedBounced`) keeps the slow pace, so its quiet still has to last.
  func startFinalLooks() {
    guard forced, forcedThreads.byOwner, !forcedBounced, case .final = phase else { return }
    finalTimer?.cancel()
    let t = DispatchSource.makeTimerSource(queue: queue)
    t.schedule(deadline: .now() + options.finalLookEvery, repeating: options.finalLookEvery)
    t.setEventHandler { [weak self] in
      guard let self else { return }
      guard self.forced, case .final = self.phase else { return self.cancelFinalLooks() }
      self.tickLocked()
    }
    finalTimer = t
    t.resume()
  }

  func cancelFinalLooks() {
    finalTimer?.cancel()
    finalTimer = nil
  }

  /// The new app, while the update to its own version is pending: a look every `settleLookEvery` until it settles, for at most `healthWait` plus a
  /// minute; then `quietPoll` alone goes on. These looks only judge and settle. The restarts onto the release stay with the updater's own looks: a
  /// Main that has just come up on the new code has not written its status yet, and a look in that moment would restart it once more.
  func startSettleLooks(after: Double? = nil) {
    guard let v = options.appVersion, let p = readPending(), p.repair != true, ReleaseManifest.compare(p.version, v) == 0 else { return }
    cancelSettleLooks()
    let t = DispatchSource.makeTimerSource(queue: queue)
    let end = DispatchTime.now().uptimeNanoseconds + UInt64((options.healthWait + 60) * 1e9)
    t.schedule(deadline: .now() + (after ?? AutoUpdater.firstLookAfter + options.settleLookEvery), repeating: options.settleLookEvery)
    t.setEventHandler { [weak self] in
      guard let self else { return }
      if self.lookOnce(restarts: false) || DispatchTime.now().uptimeNanoseconds >= end { self.cancelSettleLooks() }
    }
    settleTimer = t
    settleNap.hold()  // held-back timers would leave gaps between the looks, and a good release would never count as steady
    t.resume()
  }

  func cancelSettleLooks() {
    settleTimer?.cancel()
    settleTimer = nil
    settleNap.release()
    healthyRun = nil
  }

  /// Looking this often would call a release healthy in its first good second, and one that falls over right after would stay. So while the
  /// quick looks run, every look has to be good for `healthySteadyFor`. One that is not, or a gap nobody looked into, starts the count again.
  func steadilyHealthy(_ healthyNow: Bool) -> Bool {
    guard settleTimer != nil else { return healthyNow }
    guard healthyNow else {
      healthyRun = nil
      return false
    }
    let now = hooks.awake()
    let since = healthyRun.flatMap { now - $0.last <= AutoUpdater.healthyGap ? $0.since : nil } ?? now
    healthyRun = (since, now)
    return now - since >= options.healthySteadyFor
  }
}
