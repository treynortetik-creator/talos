import Foundation
import Testing
@testable import TalosDesktopCore

/// A fake page that never answers a probe, and a fake clock: `sleep` advances virtual time, so no test waits.
@MainActor
private final class FakePage {
  var now: Duration = .zero
  var probes = 0

  func send(_ answered: @escaping @MainActor () -> Void) { probes += 1 }

  func sleep(_ d: Duration) async { now += d }

  func judge() async -> Bool {
    await PageHangJudge.isHung(send: { self.send($0) }, sleep: { await self.sleep($0) })
  }
}

@MainActor
@Suite("PageHangJudge")
struct PageHangJudgeTests {
  @Test func aPageDeadOnBothChecksIsHung() async {
    let p = FakePage()
    #expect(await p.judge() == true)
    #expect(p.probes == 2)
    #expect(p.now >= .seconds(10), "the checks are spaced apart, not back to back: \(p.now)")
  }
}
