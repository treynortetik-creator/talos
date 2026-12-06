import Foundation

/// The opt-in for any test that CHANGES a keychain access list or partition list (an item's trusted apps, or what the `security` tool
/// calls a partition list). Such a change can leave a macOS password dialog on the owner's screen that no password clears and Cancel
/// does not close, so the only way out is to force-quit the app. It is never part of a default run.
///
/// A test that changes one must be written `@Test(.enabled(if: KeychainACLTests.allowed))` and runs only with
/// `TALOS_KEYCHAIN_ACL_TESTS=1` in the environment. Reading a list is fine and needs no opt-in. `scripts/keychain-acl-check.sh`
/// refuses a tracked file that changes one without the opt-in token.
enum KeychainACLTests {
  static var allowed: Bool { ProcessInfo.processInfo.environment["TALOS_KEYCHAIN_ACL_TESTS"] == "1" }
}
