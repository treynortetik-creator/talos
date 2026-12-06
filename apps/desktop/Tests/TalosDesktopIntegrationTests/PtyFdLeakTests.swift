import Foundation
import Testing

@testable import TalosSupervisor

/// Class 2 (resources): ptys. kern.tty.ptmx_max is 511 for the whole machine. Two things keep a finished terminal's descriptors open:
///  - the host's own descriptor on the pty (`keysFd`), which `close()` must give back (the first test);
///  - SwiftTerm's write channel, closed on the shared default queue, which does not run while every cooperative thread sleeps in a
///    test. That one only ends with a width cap on parallel tests (scripts/test.sh, 2026-11-19); the second test makes a run that
///    skipped the cap say so, instead of failing 40 tests with "fork failed: Device not configured" (2026-12-05, Delphi's nightly
///    ran `swift test` directly).
@Suite("pty descriptors are handed back")
struct PtyFdLeakTests {
  @Test func closeGivesBackTheHostsOwnDescriptor() throws {
    let host = SwiftTermPtyHost()
    try host.start(executable: "/bin/sleep", args: ["30"], env: ["PATH": "/usr/bin:/bin"], cwd: "/tmp")
    defer { host.terminate(graceSeconds: 1) }
    #expect(host.send(keys: [0x20]) == .sent, "a running host takes keys")
    host.close()
    #expect(host.send(keys: [0x20]) == .failed, "after close the host holds no descriptor to write through")
    host.close()  // twice is fine
  }

  @Test func closeBeforeStartAndAfterTheChildEndedIsHarmless() throws {
    let idle = SwiftTermPtyHost()
    idle.close()
    let done = SwiftTermPtyHost()
    try done.start(executable: "/usr/bin/true", args: [], env: ["PATH": "/usr/bin:/bin"], cwd: "/tmp")
    let until = Date().addingTimeInterval(5)
    while done.attachIfRunning(), Date() < until { usleep(20_000) }
    done.close()
    #expect(done.send(keys: [0x20]) == .failed)
  }

  /// The width cap is set by scripts/test.sh before Swift Testing starts; nothing in the process can set it later.
  @Test func theRunWasCappedInWidthSoTheDispatchPoolIsNotStarved() {
    let env = ProcessInfo.processInfo.environment
    let width = Int(env["SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH"] ?? "")
    let allowed = env["TALOS_ALLOW_UNCAPPED_TESTS"] == "1"
    #expect(
      allowed || (width ?? Int.max) < ProcessInfo.processInfo.activeProcessorCount,
      "run the suite through apps/desktop/scripts/test.sh: a bare `swift test` runs hundreds of tests at once, starves the dispatch pool and keeps every finished terminal's /dev/ptmx open until the machine's 511 are gone (set TALOS_ALLOW_UNCAPPED_TESTS=1 to run bare on purpose)"
    )
  }
}
