import Foundation
import Testing

@testable import TalosSupervisor

/// #1692: the updater's "awake" clock must not run while the Mac sleeps, or a wait meant to last 2 awake hours ends the moment the lid opens
/// after a night ("your agent was busy for 2 hours" after a few minutes of work). Every other test fakes the clock; this pins what the default is.
@Suite("Updater: the awake clock does not count sleep")
struct AutoUpdaterClockTests {
  /// CLOCK_UPTIME_RAW is the macOS clock that stops in sleep. The default hook must follow it, not the clock that keeps counting.
  @Test func theDefaultAwakeClockIsTheOneThatStopsInSleep() {
    let awake = AutoUpdater.Hooks(settings: { (true, nil) }, checkout: { nil }, look: { [] }, post: { _ in }, env: { [:] }).awake()
    let uptime = Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e9
    #expect(abs(awake - uptime) < 1, "awake \(awake) vs uptime \(uptime)")
  }
}
