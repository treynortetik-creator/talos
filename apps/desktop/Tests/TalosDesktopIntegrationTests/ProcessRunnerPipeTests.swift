import Foundation
import Testing

@testable import TalosSupervisor

/// `ProcessRunner.run` and a grandchild that keeps the output pipe open after the child exits: the run returns after its short
/// grace with what was read, and never takes the app down (MacHomesGuiTests.everyTabRendersInBothThemes aborted on
/// NSFileHandleOperationException when the read handle was closed under a reader still blocked in readDataToEndOfFile).
@Suite("Process runner: a pipe a grandchild keeps open")
struct ProcessRunnerPipeTests {
  @Test func aGrandchildHoldingStdoutOpenReturnsTheChildsOutputAndDoesNotCrash() {
    let started = Date()
    // the child prints and exits; its background grandchild inherits stdout and stderr and keeps them open for 6 s
    let r = ProcessRunner.run(["/bin/sh", "-c", "echo hello; echo oops >&2; (sleep 6) & exit 0"], timeout: 5)
    let took = Date().timeIntervalSince(started)
    #expect(r.status == 0)
    #expect(!r.timedOut)
    #expect(String(decoding: r.stdout, as: UTF8.self).hasPrefix("hello"))
    #expect(String(decoding: r.stderr, as: UTF8.self).hasPrefix("oops"))
    #expect(took < 5)  // the readers' grace, not the grandchild's 6 s
  }

  @Test func manyRunsWithAHeldPipeInARowStayUp() {
    for _ in 0..<3 {
      let r = ProcessRunner.run(["/bin/sh", "-c", "echo x; (sleep 4) & exit 0"], timeout: 3)
      #expect(r.status == 0)
    }
  }
}
