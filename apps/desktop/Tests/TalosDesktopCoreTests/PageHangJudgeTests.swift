import Foundation
import Testing
@testable import TalosDesktopCore

/// A fake page and a fake clock: `sleep` advances virtual time and delivers every answer that is due, so no test waits.
@MainActor
private final class FakePage {
  var now: Duration = .zero
  var probes = 0
  /// Virtual times at which a pending answer arrives, one per probe sent (nil: that probe is never answered).
  var answerDelays: [Duration?]
  private var due: [(Duration, () -> Void)] = []

  init(answerDelays: [Duration?]) { self.answerDelays = answerDelays }

  func send(_ answered: @escaping @MainActor () -> Void) {
    let delay = probes < answerDelays.count ? answerDelays[probes] : nil
    probes += 1
    if delay == .zero { MainActor.assumeIsolated { answered() }; return }
    if let delay { due.append((now + delay, { MainActor.assumeIsolated { answered() } })) }
  }

  func sleep(_ d: Duration) async {
    now += d
    for (at, fire) in due where at <= now { fire() }
    due.removeAll { $0.0 <= now }
  }

  func judge() async -> Bool {
    await PageHangJudge.isHung(send: { self.send($0) }, sleep: { await self.sleep($0) })
  }
}

@MainActor
@Suite("PageHangJudge")
struct PageHangJudgeTests {
  @Test func aPageThatAnswersLateOnTheFirstCheckButAnswersTheSecondIsNotHung() async {
    // First probe never answers inside its window; the second answers a moment after it is sent.
    let p = FakePage(answerDelays: [nil, .milliseconds(300)])
    #expect(await p.judge() == false)
    #expect(p.probes == 2, "it was checked twice, not once")
  }

  @Test func aPageThatAnswersTheFirstProbeLateButInsideTheSecondWindowIsNotHung() async {
    // A long synchronous paste: the first probe is answered 9 s after it was sent (after the first window ended).
    let p = FakePage(answerDelays: [.seconds(9), nil])
    #expect(await p.judge() == false)
  }

  @Test func anIdlePageWithASlowAnswerIsNotHung() async {
    let p = FakePage(answerDelays: [.seconds(4)])
    #expect(await p.judge() == false)
    #expect(p.probes == 1, "answered in the first window: no second probe needed")
  }

  @Test func anImmediateAnswerEndsTheCheckAtOnceSoTheNextTickCanProbe() async {
    let p = FakePage(answerDelays: [.zero])
    #expect(await p.judge() == false)
    #expect(p.now == .zero, "it did not sit out the window: \(p.now)")
    #expect(p.probes == 1)
  }

  @Test func aPageDeadOnBothChecksIsHung() async {
    let p = FakePage(answerDelays: [nil, nil])
    #expect(await p.judge() == true)
    #expect(p.probes == 2)
    #expect(p.now >= .seconds(10), "the checks are spaced apart, not back to back: \(p.now)")
  }

  @Test func theWindowsOutlastAStallOfSixSecondsAndTheOneSeenWhileIdle() {
    #expect(PageHangJudge.firstWindow > .seconds(6))
    #expect(PageHangJudge.firstWindow + PageHangJudge.secondWindow > .seconds(11), "idle stall seen: 11 s")
  }
}
