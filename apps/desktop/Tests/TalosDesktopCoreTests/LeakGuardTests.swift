import Testing
import TalosTestSupport

@Suite("Leak guard")
struct LeakGuardTests {
  /// macOS may rewrite `__CF_USER_TEXT_ENCODING` in the running process. That one name is not a leak; one close to it still is.
  @Test func onlyTheTextEncodingKeyMacOSRewritesIsNoLeak() {
    func state(_ v: String) -> LeakGuard.State {
      .init(cwd: "/", env: ["__CF_USER_TEXT_ENCODING": v, "__CF_USER_TEXT_ENCODING_2": v, "HOME": v], umask: 0o022, timeZone: "UTC")
    }
    #expect(LeakGuard.leaks(from: state("a"), to: state("b")) == ["env HOME changed (the home folder)", "env __CF_USER_TEXT_ENCODING_2 changed"])
  }
}
