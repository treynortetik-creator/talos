import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Backoff and crash loop")
struct RestartRulesTests {
  @Test func fiveRestartsInFifteenMinutesThenStop() {
    var l = CrashLoop()
    for t in [0.0, 10, 20, 30, 40] {
      #expect(l.mayRestart(now: t))
      l.recordRestart(now: t)
    }
    #expect(!l.mayRestart(now: 50), "the 6th crash stops")
    #expect(l.mayRestart(now: 901), "the first restart left the window")
  }

  @Test func threeAutoConfirmsInAnHour() {
    var l = CrashLoop()
    for t in [0.0, 100, 200] { l.recordAutoConfirm(now: t) }
    #expect(!l.mayAutoConfirm(now: 300))
    #expect(l.mayAutoConfirm(now: 3601))
  }
}
