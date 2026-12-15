import Foundation
import TalosTestSupport
import Testing

@testable import TalosDesktop

/// `TmuxWorld.direct` on a Mac without the tmux binary (#1537): the run fails, and the read of the pipe must not wait for a write end
/// that is still open here. Needs no GUI and no tmux, so it runs in every `swift test`.
@Suite("TmuxWorld.direct without a tmux binary")
struct TmuxWorldRunTests {
  @Test func aMissingBinaryAnswersAtOnceInsteadOfHangingOnThePipe() {
    let done = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable { var out: String? }
    let box = Box()
    Thread.detachNewThread {
      box.out = TmuxWorld.direct("talos-test-none", ["list-clients"], tmux: "/nonexistent/talos-test/tmux")
      done.signal()
    }
    #expect(done.wait(timeout: .now() + 10 * waitScale) == .success, "direct() never returned: the pipe's write end stayed open")
    #expect(box.out == "")
  }
}
