import Foundation
import Testing
@testable import TalosDesktop

fileprivate final class FakePower: PowerSource {
  var onAC = true; let batteryPercent: Int? = nil
}

fileprivate final class FakeAssertions: SleepAssertions {
  var live: Set<UInt32> = []
  var nextId: UInt32 = 100
  var takes = 0
  var refuse = false
  var badReleases = 0
  func take(reason: String) -> UInt32? {
    takes += 1
    if refuse { return nil }
    nextId += 1
    live.insert(nextId)
    return nextId
  }
  func release(_ id: UInt32) {
    if live.remove(id) == nil { badReleases += 1 }
  }
}

@MainActor
@Suite("KeepAwake")
struct KeepAwakeTests {
  fileprivate func make(ac: Bool = true) -> (KeepAwake, FakePower, FakeAssertions) {
    let p = FakePower()
    p.onAC = ac
    let a = FakeAssertions()
    return (KeepAwake(power: p, assertions: a), p, a)
  }

  @Test func onBatteryHoldsNothingAndLetsGoWhenUnplugged() {
    let (k, p, a) = make(ac: false)
    k.setMode(.pluggedIn)
    #expect(a.live.isEmpty)
    #expect(k.status == .waitingForPower)
    p.onAC = true
    k.powerChanged()
    #expect(a.live.count == 1)
    p.onAC = false
    k.powerChanged()
    #expect(a.live.isEmpty && a.badReleases == 0)
    #expect(k.status == .waitingForPower)
    p.onAC = true
    k.powerChanged()
    #expect(a.live.count == 1)
  }
}
