import Foundation
import Testing

/// Leaks on purpose, so scripts/guards-test.sh can prove the run's leak guard fails `test.sh` (exit 1, the `LEAK GUARD` line, a key name
/// and no value). Off unless TALOS_LEAK_CANARY=1, and then it must be the only test run (`--filter LeakGuardCanary`): it changes the
/// process for good. The value below is what the script looks for in the output.
@Suite("LeakGuardCanary")
struct LeakGuardCanaryTests {
  static let secret = "leak-canary-secret-value-6d2f"

  @Test(.enabled(if: envFlag("TALOS_LEAK_CANARY")))
  func leavesAnEnvKeyAndTheUmaskChanged() {
    setenv("TALOS_LEAK_CANARY_KEY", Self.secret, 1)
    umask(0o077)
  }
}
