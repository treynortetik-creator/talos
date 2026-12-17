import Foundation

/// #1692: the clock every wait of the updater counts on. It must stop while the Mac sleeps (CLOCK_UPTIME_RAW), or a wait of 2 awake hours is used
/// up by one night's sleep and the first look after the lid opens gives up with "your agent was busy for 2 hours". CLOCK_MONOTONIC keeps counting
/// through sleep on macOS, so it is not used here (the supervisor's own awake clock is the same uptime clock).
extension AutoUpdater {
  static func awakeSeconds() -> Double { Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e9 }
}
