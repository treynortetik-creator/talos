import Foundation

/// The test run's leak guard: what the whole `swift test` run changed in the process and did not put back. Swift Testing runs tests
/// at the same time in one process, and the working folder, the environment, the umask and the default time zone belong to the
/// process, so a change cannot be blamed on one test or one suite while others run. The guard therefore compares the process when the
/// test bundle is loaded (before any test) with the process at exit (after every test), and names each thing that differs.
/// It cannot say WHICH test did it: rerun the suspect suite alone (`--filter`) to find out; the guard runs on every filter.
///
/// Env values are never read into a message: a value can be a secret, so only key names appear (the state keeps a digest per key).
/// The umask can only be read by setting it, so `current()` (the only reader of the real process) runs at load and at exit, when no
/// test runs; no test calls it, and tests build a `State` from values.
/// Same checks as the TypeScript guard in packages/testkit/src/leak-guard.ts, minus two: no Date or timer stubs (no Swift test fakes
/// them), and no wall-clock check (nothing in a Swift test process can move the system clock without root, so the check could only
/// raise a false alarm when the machine's clock is stepped by network time during a long run).
public enum LeakGuard {
  /// What the guard compares. Holds no env value: only a digest per key.
  public struct State: Equatable, Sendable {
    /// `nil` when the working folder was removed under the process.
    public var cwd: String?
    public var envDigest: [String: Int]
    public var umask: UInt16
    public var timeZone: String

    public init(cwd: String?, env: [String: String], umask: UInt16, timeZone: String) {
      self.cwd = cwd
      self.envDigest = env.mapValues { $0.hashValue }
      self.umask = umask
      self.timeZone = timeZone
    }
  }

  // Env keys named with their role, so the failure says what a changed HOME or TZ breaks.
  private static let roles = ["HOME": " (the home folder)", "TZ": " (the time zone)"]

  /// The one key macOS rewrites in the running process itself: WebKit asks for the text encoding, and with a scratch HOME the answer can
  /// differ from the one the process started with. No test sets it. Nothing else belongs here: a test puts back what it changes.
  private static let setByMacOS = "__CF_USER_TEXT_ENCODING"

  /// The real process as it is now. Sets and restores the umask (the only way to read it): call it only when no test is running.
  static func current() -> State {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
    let cwd = getcwd(&buf, buf.count) == nil ? nil : String(cString: buf)
    let mask = umask(0)
    umask(mask)
    return State(cwd: cwd, env: ProcessInfo.processInfo.environment, umask: UInt16(mask), timeZone: TimeZone.current.identifier)
  }

  /// Every leak from `a` (the start) to `b` (now), one plain line each; empty when the process is as the run found it. There is no
  /// allowlist for tests: a fixture that changes the env on purpose restores it (EnvScope, SavedEnv). Only `setByMacOS` is left out.
  public static func leaks(from a: State, to b: State) -> [String] {
    var out: [String] = []
    if a.cwd != b.cwd { out.append("cwd changed") }
    for k in Set(a.envDigest.keys).union(b.envDigest.keys).sorted()
    where a.envDigest[k] != b.envDigest[k] && k != setByMacOS {
      let what = a.envDigest[k] == nil ? "added" : b.envDigest[k] == nil ? "removed" : "changed"
      out.append("env \(k) \(what)\(roles[k] ?? "")")
    }
    if a.umask != b.umask { out.append("umask changed (\(String(a.umask, radix: 8)) to \(String(b.umask, radix: 8)))") }
    if a.timeZone != b.timeZone { out.append("time zone changed (\(a.timeZone) to \(b.timeZone))") }
    return out
  }

  /// The failure text for a run, or nil when it left nothing changed.
  public static func report(from a: State, to b: State) -> String? {
    let l = leaks(from: a, to: b)
    return l.isEmpty ? nil : "LEAK GUARD: the test run left process state changed (restore it in a defer; this names what, not which test, "
      + "because tests run at the same time: rerun the suspect suite with --filter): " + l.joined(separator: "; ")
  }

  // MARK: the run's own hook

  /// The process when the bundle loaded; nil until the load hook has run (a test asserts it has).
  public nonisolated(unsafe) private(set) static var start: State?

  static func begin() {
    start = current()
    atexit {
      guard let s = LeakGuard.start else { return }
      // A suite still holds env keys: the process is ending in the middle of a test (something called exit(), as an AppKit nested event
      // loop does: see Support.swift). That is not a leak, and the run did not finish, so it fails with that said.
      let held = EnvScope.process.heldKeys
      let r =
        held.isEmpty
        ? LeakGuard.report(from: s, to: LeakGuard.current())
        : "LEAK GUARD: the test process exited while a suite was still running (it held \(held.joined(separator: ", "))), so the run did not finish; "
          + "this is not an env leak. Run each window suite in its own process (scripts/gui-tests.sh)."
      guard let r else { return }
      fputs(r + "\n", stderr)
      fflush(stdout)
      _exit(1)  // atexit cannot return a status; an exit code of 1 fails `swift test`
    }
  }
}

// Runs when the test bundle is loaded, before any test (a C `constructor`).
@used @section("__DATA,__mod_init_func")
private let leakGuardBoot: @convention(c) () -> Void = { LeakGuard.begin() }
