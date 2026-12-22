import Foundation
import TalosDesktopCore

/// #1692: the clock every wait of the updater counts on. It must stop while the Mac sleeps (CLOCK_UPTIME_RAW), or a wait of 2 awake hours is used
/// up by one night's sleep and the first look after the lid opens gives up with "your agent was busy for 2 hours". CLOCK_MONOTONIC keeps counting
/// through sleep on macOS, so it is not used here (the supervisor's own awake clock is the same uptime clock).
extension AutoUpdater {
  static func awakeSeconds() -> Double { Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e9 }

  /// When a process started, on that same clock: the kernel notes it at the fork (in ticks). So the swap's start needs no field in
  /// pending.json, which the OLD app writes, and a restart of this app does not start the count again. nil: gone, or not ours to ask about.
  /// The tick rate is hw.tbfrequency, not mach_timebase_info: under Rosetta that one answers 1/1 while these ticks stay the chip's own.
  static func awakeStart(_ pid: Int32) -> Double? {
    var use = rusage_info_v0()
    var perSecond: UInt64 = 0
    var size = MemoryLayout<UInt64>.size
    let rc = withUnsafeMutablePointer(to: &use) {
      $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V0, $0) }
    }
    guard rc == 0, sysctlbyname("hw.tbfrequency", &perSecond, &size, nil, 0) == 0, perSecond > 0 else { return nil }
    return Double(use.ri_proc_start_abstime) / Double(perSecond)
  }

  /// Whether the pending update's swap counts as still at work; one over its time is stopped here.
  func swapAlive(_ p: AutoUpdate.Pending, result: AutoUpdate.Result?) -> Bool {
    var alive = AutoUpdate.helperAlive(p, awake: hooks.awake(), processStart: hooks.processStart, awakeStart: hooks.processAwakeStart)
    // over its time with the swap still there: its group is asked to stop (its trap puts the checkout back), then it gets two minutes
    // never when this app IS the new version and has reported healthy: the swap is about to say ok, and stopping it then would roll back
    let reportedHealthy = options.appVersion.map { ReleaseManifest.compare($0, p.version) == 0 } == true
      && FileManager.default.fileExists(atPath: healthPath(p.version))
    if !alive, !reportedHealthy, result == nil, p.helper_pid > 1, let want = p.helper_started, let got = hooks.processStart(p.helper_pid),
      abs(got - want) < 0.001
    {
      let now = hooks.awake()
      if stopAskedAt == nil {
        stopAskedAt = now
        hooks.stopGroup(p.helper_pid)
        audit("apply_over_time", ["version": p.version, "pid": "\(p.helper_pid)"])
      }
      alive = now - (stopAskedAt ?? now) < 120
    }
    return alive
  }
}
