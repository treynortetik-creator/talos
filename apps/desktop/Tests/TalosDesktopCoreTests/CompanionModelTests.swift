import Foundation
import Testing

@testable import TalosDesktopCore

/// A fake clock around the reducer. `mono` is the monotonic clock (hysteresis, asleep); `wall` is the wall clock (quiet, Morning,
/// Rounds). They move together unless a test jumps one.
struct Rig {
  var model: CompanionModel
  var inputs = CompanionInputs()
  var env = CompanionEnv()
  var mono: TimeInterval = 1000
  var wall: Date
  var last: CompanionOutput?
  var log: [CompanionOutput] = []

  /// 2026-10-31 09:00 in a fixed UTC-5 zone (no DST) = 14:00 UTC.
  static let fixedUtcMinus5 = TimeZone(identifier: "Etc/GMT+5")!
  static let start = Date(timeIntervalSince1970: 1_793_455_200)  // 2026-10-31 14:00:00 UTC

  init(random: @escaping (ClosedRange<Double>) -> Double = { $0.lowerBound }) {
    model = CompanionModel(random: random)
    wall = Self.start
    inputs.quiet = false
    inputs.session = .running(busy: false)
    inputs.agentName = "Talos"
  }

  @discardableResult mutating func tick(_ dt: TimeInterval = 0) -> CompanionOutput {
    mono += dt
    wall += dt
    let o = model.update(inputs, env: env, mono: mono, wall: wall)
    record(o)
    return o
  }
  mutating func record(_ o: CompanionOutput) {
    last = o
    log.append(o)
  }
  @discardableResult mutating func advance(_ seconds: TimeInterval, step: TimeInterval = 0.5) -> CompanionOutput {
    var left = seconds
    var o = tick(0)
    while left > 0 {
      let d = min(step, left)
      o = tick(d)
      left -= d
    }
    return o
  }
  @discardableResult mutating func click() -> CompanionOutput {
    let o = model.click(mono: mono, wall: wall)
    record(o)
    return o
  }
  var anims: [String] { log.compactMap { $0.animation?.clip } }
  var bubbles: [String] { log.compactMap { $0.bubble?.bubble.text } }
}

@Suite("Companion reducer: states")
struct CompanionStateTests {
  @Test func idleByDefaultAndNotSetUpReadsNotSetUp() {
    var r = Rig()
    r.inputs.session = .notConfigured
    let o = r.tick()
    #expect(o.state == .idle)
    #expect(o.word == "Not set up")
    #expect(o.rest == .idle)
  }

  @Test func needsYouWavesThenWaitsAndSaysSo() {
    var r = Rig()
    r.tick()
    r.inputs.needs = 2
    let o = r.tick(1)
    #expect(o.state == .needsYou)
    #expect(o.animation?.clip == "waving")
    #expect(o.rest == .holdStill("waiting"))
    #expect(o.word == "Needs you · 2")
    #expect(o.bubble?.bubble.text == "Talos needs you")
  }

}

@Suite("Companion reducer: hysteresis")
struct CompanionHysteresisTests {

}

@Suite("Companion reducer: asleep, quiet, mic, motion")
struct CompanionClampTests {

  @Test func quietKeepsTheLookOfTheStateWithNoBubbleAndADotIfAnythingCollected() {
    var r = Rig()
    r.inputs.quiet = true
    r.inputs.collected = 3
    r.tick()
    r.inputs.needs = 1
    let o = r.tick(1)
    #expect(o.state == .needsYou)
    #expect(o.rest != .statue, "quiet hours never make him a statue")
    #expect(o.rest == .holdStill("waiting"), "he looks as he does by day")
    #expect(o.animation != nil, "and moves as he does by day")
    #expect(o.bubble == nil, "banners and bubbles stay off")
    #expect(o.dot)
    #expect(o.word == "Needs you · 1", "hover tells the truth")
  }

}

@Suite("Companion reducer: beats")
struct CompanionBeatTests {

}

@Suite("Companion reducer: Morning, Rounds, wake")
struct CompanionDayTests {
  let quiet = QuietWindow(start: 22 * 60, end: 6 * 60, timeZone: Rig.fixedUtcMinus5)

}

@Suite("Click gate")
struct ClickGateTests {

}

@Suite("Companion clamps gate every path alike")
struct CompanionGateTests {
  enum Cause: CaseIterable { case mic, notYetKnown }

  func close(_ r: inout Rig, _ c: Cause) {
    switch c {
    case .mic: r.env.micRunning = true
    case .notYetKnown: r.inputs.quiet = nil
    }
  }

}

// MARK: review of PR #106: the reducer findings

@Suite("Companion reducer: review fixes")
struct CompanionReviewFixTests {
  let quiet = QuietWindow(start: 22 * 60, end: 6 * 60, timeZone: Rig.fixedUtcMinus5)

}
