import Foundation

/// Every `wait` returns as soon as its event happens, so a longer limit costs time only in a failing test. Each limit is stretched
/// by 3 times TALOS_TEST_TIME_FACTOR (1 when unset or below 1); TALOS_TEST_WAIT_SCALE overrides it. Checks that something does NOT
/// happen use fixed windows and are not stretched.
public let waitScale = readWaitScale(ProcessInfo.processInfo.environment)

public func readWaitScale(_ env: [String: String]) -> Double {
  if let s = env["TALOS_TEST_WAIT_SCALE"], let v = Double(s), v > 0 { return v }
  // the same reading as vitest.config.ts: a factor below 1 never shortens a wait
  guard let s = env["TALOS_TEST_TIME_FACTOR"], let f = Double(s), f.isFinite, f >= 1 else { return 3 }
  return 3 * f
}

/// Most seconds a fake agent lives (`FAKE_MAX_LIFETIME`); longer than the slowest case on a loaded Mac (120 s was too short).
public let fakeMaxLifetime = "900"
