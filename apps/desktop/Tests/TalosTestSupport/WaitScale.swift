import Foundation

/// Every `wait` in these tests waits for something that should happen, and returns as soon as it does, so a longer limit only
/// costs time when a test is failing anyway. CI runs these beside other suites on a loaded Mac, where a worker that parks in
/// 1 s on a quiet one can take several, so each limit is stretched by this factor: 3 times the machine's time factor
/// (TALOS_TEST_TIME_FACTOR, which the gate and CI set by the machine's cores and load; 1 when unset or not a number of 1 or more).
/// TALOS_TEST_WAIT_SCALE overrides it (1 = as written). Checks that something does NOT happen use fixed windows (`staysUp`,
/// `usleep`, or `waitUntil(exact: true)`) and are not stretched. `waitUntil` (WaitUntil.swift) stretches its own limit by it.
public let waitScale = readWaitScale(ProcessInfo.processInfo.environment)

public func readWaitScale(_ env: [String: String]) -> Double {
  if let s = env["TALOS_TEST_WAIT_SCALE"], let v = Double(s), v > 0 { return v }
  // the same reading as vitest.config.ts: a factor below 1 never shortens a wait
  guard let s = env["TALOS_TEST_TIME_FACTOR"], let f = Double(s), f.isFinite, f >= 1 else { return 3 }
  return 3 * f
}

/// How many seconds a fake agent lives at most (`FAKE_MAX_LIFETIME`), so one whose run was killed does not stay behind. It must be
/// longer than the slowest case on a loaded machine: at 120 s the fake was gone before a case of 328 s typed its message, and the
/// case failed with "nothing typed".
public let fakeMaxLifetime = "900"
