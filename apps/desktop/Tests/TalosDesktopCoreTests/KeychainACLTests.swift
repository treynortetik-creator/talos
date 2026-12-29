import Foundation

/// The opt-in for any test that CHANGES a keychain access or partition list; that can leave a password dialog no one can close.
/// Write it `@Test(.enabled(if: KeychainACLTests.allowed))`; it runs only with `TALOS_KEYCHAIN_ACL_TESTS=1`. Reading a list needs no
/// opt-in. `scripts/keychain-acl-check.sh` refuses a tracked file that changes one without the token.
enum KeychainACLTests {
  static var allowed: Bool { ProcessInfo.processInfo.environment["TALOS_KEYCHAIN_ACL_TESTS"] == "1" }
}
