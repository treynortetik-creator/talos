import Foundation
import TalosTestSupport
import Testing

/// The run's leak guard names what the whole test run changed in the process. Every case here builds states from values (a deliberate
/// leak is a changed copy): no test reads or changes the real cwd, env, umask or time zone, because other tests run beside them and
/// reading the umask sets it for a moment. The real reader runs once at load and once at exit; scripts/guards-test.sh drives the whole
/// path (hook, exit code, message) with a test that leaks on purpose (LeakGuardCanaryTests).
@Suite("LeakGuard")
struct LeakGuardTests {
  private func clean() -> LeakGuard.State {
    LeakGuard.State(cwd: "/work", env: ["PATH": "/usr/bin", "HOME": "/home/alex"], umask: 0o022, timeZone: "UTC")
  }

  @Test func theLoadHookRanBeforeTheTests() throws {
    let s = try #require(LeakGuard.start, "the guard's load hook did not run: nothing would be checked at exit")
    #expect(s.cwd != nil)
    #expect(!s.envDigest.isEmpty)
    #expect(s.umask <= 0o777)
    #expect(!s.timeZone.isEmpty)
  }

  @Test func aCleanRunLeaksNothing() {
    #expect(LeakGuard.leaks(from: clean(), to: clean()).isEmpty)
    #expect(LeakGuard.report(from: clean(), to: clean()) == nil)
  }

  @Test func aMovedWorkingFolderIsNamed() {
    var b = clean()
    b.cwd = "/elsewhere"
    #expect(LeakGuard.leaks(from: clean(), to: b) == ["cwd changed"])
    b.cwd = nil  // the folder was removed while it was the working folder
    #expect(LeakGuard.leaks(from: clean(), to: b) == ["cwd changed"])
  }

  @Test func anAddedRemovedAndChangedEnvKeyIsNamedByKeyAlone() {
    let b = LeakGuard.State(
      cwd: "/work", env: ["HOME": "/home/other", "TALOS_NEW": "1", "TZ": "UTC"], umask: 0o022, timeZone: "UTC")
    #expect(
      LeakGuard.leaks(from: clean(), to: b) == [
        "env HOME changed (the home folder)", "env PATH removed", "env TALOS_NEW added", "env TZ added (the time zone)",
      ])
  }

  @Test func anEnvValueNeverReachesTheMessageOrTheState() throws {
    let secret = "s3cret-\(UUID().uuidString)"
    let after = LeakGuard.State(
      cwd: "/work", env: ["PATH": "/usr/bin", "HOME": "/home/alex", "TALOS_SECRET_KEY": secret], umask: 0o022, timeZone: "UTC")
    let text = try #require(LeakGuard.report(from: clean(), to: after))
    #expect(text.contains("env TALOS_SECRET_KEY added"))
    #expect(!text.contains(secret))
    // a changed value is named the same way, and the old value is not in it either
    let changed = LeakGuard.State(cwd: "/work", env: ["PATH": secret, "HOME": "/home/alex"], umask: 0o022, timeZone: "UTC")
    let text2 = try #require(LeakGuard.report(from: clean(), to: changed))
    #expect(text2.contains("env PATH changed"))
    #expect(!text2.contains(secret))
    #expect(!text2.contains("/usr/bin"))
    // a failed #expect that prints a state shows no value either
    #expect(!"\(after)".contains(secret))
  }

  @Test func aChangedUmaskIsNamedInOctal() {
    var b = clean()
    b.umask = 0o077
    #expect(LeakGuard.leaks(from: clean(), to: b) == ["umask changed (22 to 77)"])
  }

  @Test func aChangedTimeZoneIsNamed() {
    var b = clean()
    b.timeZone = "Etc/GMT+5"
    #expect(LeakGuard.leaks(from: clean(), to: b) == ["time zone changed (UTC to Etc/GMT+5)"])
  }

  @Test func everyLeakIsListedInOneReport() throws {
    let b = LeakGuard.State(cwd: "/elsewhere", env: ["X": "1", "PATH": "/usr/bin", "HOME": "/home/alex"], umask: 0, timeZone: "Etc/GMT+5")
    let r = try #require(LeakGuard.report(from: clean(), to: b))
    for part in ["LEAK GUARD", "cwd changed", "env X added", "umask changed (22 to 0)", "time zone changed", "--filter"] {
      #expect(r.contains(part), "\(part)")
    }
  }

  // MARK: EnvScope and SavedEnv, on a dictionary: no real env is touched

  private final class FakeEnv {
    var d: [String: String]
    init(_ d: [String: String]) { self.d = d }
    var backend: EnvBackend { EnvBackend(get: { self.d[$0] }, set: { self.d[$0] = $1 }, unset: { self.d[$0] = nil }) }
    var state: LeakGuard.State { LeakGuard.State(cwd: "/work", env: d, umask: 0o022, timeZone: "UTC") }
  }

  private func scratchPlan(_ old: (String) -> String?) -> [String: String?] {
    ["HOME": "/scratch", "CFFIXED_USER_HOME": "/scratch", "TALOS_APP_HOME": nil, "PATH": "/scratch/bin:" + (old("PATH") ?? "/usr/bin")]
  }

  @Test func aScopePutsEveryKeyBackIncludingOnesThatWereUnsetOrSet() {
    let env = FakeEnv(["HOME": "/home/alex", "PATH": "/usr/bin", "TALOS_APP_HOME": "/home/alex/app"])
    let scope = EnvScope(env.backend)
    let hold = scope.enter(scratchPlan)
    #expect(env.d == ["HOME": "/scratch", "CFFIXED_USER_HOME": "/scratch", "PATH": "/scratch/bin:/usr/bin"], "inside: scratch, the session key gone")
    scope.leave(hold)
    #expect(env.d == ["HOME": "/home/alex", "PATH": "/usr/bin", "TALOS_APP_HOME": "/home/alex/app"], "a key that was unset is unset again, the others are as they were")
    #expect(LeakGuard.leaks(from: FakeEnv(["HOME": "/home/alex", "PATH": "/usr/bin", "TALOS_APP_HOME": "/home/alex/app"]).state, to: env.state).isEmpty)
  }

  @Test func holdersOfTheSameKeyOverlapInAnyOrderAndTheFirstChangeStands() {
    let env = FakeEnv(["HOME": "/home/alex", "TALOS_APP_HOME": "/home/alex/app"])
    let scope = EnvScope(env.backend)
    let scrub = scope.enter { _ in ["TALOS_APP_HOME": nil] }  // a suite that hides the session's keys ...
    let world = scope.enter { _ in ["HOME": "/one", "TALOS_APP_HOME": nil] }  // ... and a scratch world inside it
    let other = scope.enter { _ in ["HOME": "/two"] }
    #expect(env.d == ["HOME": "/one"] && scope.isHeld("HOME") && scope.isHeld("TALOS_APP_HOME"))
    scope.leave(scrub)  // not last-in-first-out
    #expect(env.d == ["HOME": "/one"], "the world still holds both keys")
    scope.leave(world)
    #expect(env.d == ["HOME": "/one", "TALOS_APP_HOME": "/home/alex/app"], "the session key is back; the other holder still holds HOME")
    scope.leave(other)
    #expect(env.d == ["HOME": "/home/alex", "TALOS_APP_HOME": "/home/alex/app"] && !scope.isHeld("HOME"))
  }

  @Test func savedEnvPutsBackAKeyThatWasUnsetOrSet() {
    let env = FakeEnv(["A": "1"])
    let a = SavedEnv("A", backend: env.backend)
    let b = SavedEnv("B", backend: env.backend)
    env.d["A"] = "2"
    env.d["B"] = "x"
    a.restore()
    b.restore()
    #expect(env.d == ["A": "1"])
  }

  @Test func aLaterLeakOfAKeyAnEarlierScopeTouchedIsStillCaught() throws {
    let env = FakeEnv(["HOME": "/home/alex", "PATH": "/usr/bin", "TALOS_COMPANION_DIR": "/art"])
    let start = env.state
    // an earlier suite changes HOME, PATH and the companion dir and puts them back: nothing is left to see
    let scope = EnvScope(env.backend)
    scope.leave(scope.enter(scratchPlan))
    let saved = SavedEnv("TALOS_COMPANION_DIR", backend: env.backend)
    env.d["TALOS_COMPANION_DIR"] = "/fixtures"
    saved.restore()
    #expect(LeakGuard.report(from: start, to: env.state) == nil)
    // a later test changes the same keys and does not restore them: the guard still names each, because it holds no allowance
    env.d["HOME"] = "/elsewhere"
    env.d["PATH"] = nil
    env.d["TALOS_COMPANION_DIR"] = "/other"
    let text = try #require(LeakGuard.report(from: start, to: env.state))
    for part in ["env HOME changed (the home folder)", "env PATH removed", "env TALOS_COMPANION_DIR changed"] { #expect(text.contains(part), "\(part)") }
    // and a key the scope unset and restored, left unset by a later test, is named too
    env.d["TALOS_APP_HOME"] = "/live-session"
    #expect(LeakGuard.leaks(from: start, to: env.state).contains("env TALOS_APP_HOME added"))
  }
}
