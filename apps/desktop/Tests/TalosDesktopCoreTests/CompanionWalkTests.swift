import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

/// What the controller decides about a walk, as plain functions and the model's answers to them. The window work itself (the
/// panel moving, the timers) needs a real panel and is covered by the GUI tests.
@Suite("Companion walks: the decisions")
struct CompanionWalkTests {
  typealias Kind = CompanionWalkKind

  @Test func nothingStartsWhileAWalkIsUnderWayAndRoundsWinOverAWander() {
    #expect(Kind.requested(roundsDue: true, wanderDue: true, walking: false) == .rounds, "both due: Rounds")
    #expect(Kind.requested(roundsDue: true, wanderDue: false, walking: false) == .rounds)
    #expect(Kind.requested(roundsDue: false, wanderDue: true, walking: false) == .wander, "only the wander is due")
    #expect(Kind.requested(roundsDue: false, wanderDue: false, walking: false) == nil)
    for (rounds, wander) in [(true, true), (true, false), (false, true)] {
      #expect(Kind.requested(roundsDue: rounds, wanderDue: wander, walking: true) == nil, "already walking: rounds \(rounds), wander \(wander)")
    }
  }

  @Test func aWanderGoesSixtyFourPointsOutAndRoundsOneHundredNinetyTwo() {
    #expect(Kind.wander.reach == 64 && Kind.rounds.reach == 192)
    let size = CompanionPlacement.standardSize
    let screen = CGRect(x: 0, y: 70, width: 1920, height: 985)
    let start = CGPoint(x: 400, y: 78)
    func farthest(_ k: Kind) -> CGFloat {
      let xs = CompanionPlacement.roundsPath(start: start, size: size, in: screen, reach: k.reach).xs
      return xs.map { abs($0 - start.x) }.max() ?? 0
    }
    #expect(farthest(.wander) == 64, "one cycle of 64 pt")
    #expect(farthest(.rounds) == 192, "three cycles of 64 pt")
  }

  @Test func neitherWalkStartsWhereHeCannotBeSeen() {
    for kind in [Kind.wander, Kind.rounds] {
      #expect(kind.mayStart(visible: true), "\(kind)")
      #expect(!kind.mayStart(visible: false), "\(kind): display asleep, screen locked or panel covered")
    }
  }

  // MARK: one clock

  @Test func eachLegTakesItsDistanceOverFortyEightPointsASecondAndTheWalkIsUnderEightSeconds() {
    let plan = CompanionWalkPlan(homeX: 400, places: [592, 400])
    #expect(CompanionWalkPlan.speed == 48)
    #expect(plan.legs.count == 2)
    #expect(plan.legs[0].duration == 192.0 / 48.0 && plan.legs[1].duration == 4)
    #expect(plan.total == 8 && plan.total <= CompanionWalkPlan.ceiling)
    let wander = CompanionWalkPlan(homeX: 400, places: [464, 400])
    #expect(wander.legs.map(\.duration) == [64.0 / 48.0, 64.0 / 48.0])
  }

  @Test func theTurnIsOneInstantTheNewLegStartsWhereTheOldOneEndsAndFacesBack() {
    let plan = CompanionWalkPlan(homeX: 400, places: [592, 400])
    #expect(plan.legs[1].start == plan.legs[0].end, "clip swap and the new leg share one timestamp")
    #expect(plan.legs[0].facingRight && !plan.legs[1].facingRight)
    let left = CompanionWalkPlan(homeX: 400, places: [208, 400])
    #expect(!left.legs[0].facingRight && left.legs[1].facingRight)
    #expect(plan.legIndex(at: 3.99) == 0 && plan.legIndex(at: 4.0) == 1 && plan.legIndex(at: 8.0) == nil)
  }

  @Test func aTurnTimerThatFiresLateLeavesHimStandingAtTheTurnNotAlreadyWalkingBack() {
    // The leg's slide has ended and the clip swap waits on its timer: where he is shown must be the end of the leg on screen.
    let plan = CompanionWalkPlan(homeX: 400, places: [592, 400])
    #expect(plan.x(at: 4.01) < 592, "the plan itself has turned")
    #expect(plan.x(at: 4.01, onLeg: 0) == 592 && plan.legs[0].facingRight)
    #expect(plan.x(at: 2, onLeg: 0) == plan.x(at: 2), "inside the leg nothing changes")
    #expect(plan.x(at: 4.01, onLeg: 1) == plan.x(at: 4.01))
    #expect(plan.x(at: 9, onLeg: 1) == 400)
  }

  @Test func positionIsLinearInTimeSoNoHopsAndEndsAtHome() {
    let plan = CompanionWalkPlan(homeX: 400, places: [592, 400])
    var prev = plan.x(at: 0)
    #expect(prev == 400)
    for i in 1...800 {
      let x = plan.x(at: Double(i) / 100)
      #expect(abs(abs(x - prev) - 0.48) < 1e-6, "0.48 pt every 10 ms at 48 pt/s, step \(i)")
      prev = x
    }
    #expect(plan.x(at: 99) == 400)
  }

  @Test func theCellComesFromTheClipsOwnMillisecondsNotAFixedRate() {
    for ms in [83, 140] {
      let cells = Array(repeating: ms, count: 16)
      #expect(CompanionWalkPlan.cell(at: 0, cellMs: cells) == 0)
      #expect(CompanionWalkPlan.cell(at: Double(ms) / 1000 * 3.5, cellMs: cells) == 3)
      #expect(CompanionWalkPlan.cell(at: Double(ms * 16) / 1000, cellMs: cells) == 0, "a whole cycle later: feet together")
    }
    #expect(CompanionWalkPlan.cell(at: 0.15, cellMs: [100, 200, 50]) == 1, "uneven cells keep their own length")
  }

  @Test func thePointerCheckUsesWhereHeIsNowNotWhereTheWalkStarted() {
    let plan = CompanionWalkPlan(homeX: 400, places: [592, 400])
    let size = CGSize(width: 96, height: 104)
    let far = CGPoint(x: 560, y: 120)  // over him at t = 3 s (x = 544), 160 pt from home
    #expect(!plan.pointerIsNear(far, at: 0, y: 78, size: size), "at the start he is 160 pt away")
    #expect(plan.pointerIsNear(far, at: 3, y: 78, size: size), "at 3 s he is under it")
    #expect(plan.pointerIsNear(CGPoint(x: 544 - 59, y: 120), at: 3, y: 78, size: size) && !plan.pointerIsNear(CGPoint(x: 544 - 61, y: 120), at: 3, y: 78, size: size), "60 pt margin")
    #expect(!plan.pointerIsNear(CGPoint(x: 410, y: 120), at: 4, y: 78, size: size), "at the turn he is 192 pt from home")
  }

  @Test func theOnlyRepeatingTimerOfAWalkIsTheSixHertzPointerCheck() {
    #expect(CompanionWalkPlan.checkInterval >= 1.0 / 6.0 - 1e-9, "no repeating timer faster than 6 Hz")
  }

  /// A rig with three Rounds slots later today and a wander waiting.
  func rigWithBoth() -> Rig {
    let dice: (ClosedRange<Double>) -> Double = { $0 == CompanionModel.wanderGap ? $0.lowerBound : $0.upperBound }
    var r = Rig(random: dice)
    var plan = CompanionModel.Carry()
    plan.roundsDay = CompanionModel.dayKey(r.wall, window: nil)
    plan.roundsSlots = [10_000, 20_000, 30_000].map { r.wall.addingTimeInterval($0) }
    r.model = CompanionModel(random: dice, carry: plan)
    r.env.secondsSinceInput = 1
    r.env.antics = [:]
    r.advance(61, step: 1)
    return r
  }

  @Test func aDeclinedWalkDropsTheRoundsSlotOrRedrawsTheWanderWaitAccordingToItsKind() {
    var r = rigWithBoth()
    #expect(r.last?.wanderDue == true && r.model.carry.roundsSlots.count == 3, "setup: a wander waits and three slots are planned")
    r.record(r.model.walkDeclined(.wander, mono: r.mono, wall: r.wall))
    #expect(r.last?.wanderDue == false, "the wander wait starts over")
    #expect(r.model.carry.roundsSlots.count == 3, "a declined wander costs no Rounds slot")
    r.advance(61, step: 1)
    #expect(r.last?.wanderDue == true, "setup: due again")
    r.record(r.model.walkDeclined(.rounds, mono: r.mono, wall: r.wall))
    #expect(r.model.carry.roundsSlots.count == 2, "a declined Rounds drops its slot")
    #expect(r.last?.wanderDue == true, "and does not touch the wander wait")
  }

  @Test func aStartedWalkSpendsTheRoundsSlotOrTheWanderWaitAccordingToItsKind() {
    var r = rigWithBoth()
    r.record(r.model.walkStarted(.wander, mono: r.mono, wall: r.wall))
    #expect(r.last?.wanderDue == false, "the wander wait starts over")
    #expect(r.model.carry.roundsSlots.count == 3, "a wander costs no Rounds slot")
    var s = rigWithBoth()
    s.record(s.model.walkStarted(.rounds, mono: s.mono, wall: s.wall))
    #expect(s.model.carry.roundsSlots.count == 2, "Rounds spend their slot")
  }

  // MARK: the walk clip survives a redraw that did not come from the model

  @Test func aWalkRestartsItsClipWhenAnythingCutItAndOnlyThen() {
    typealias C = CompanionWalkClip
    // The clip was cut by a redraw (a window occlusion change, an art reload): he is walking but nothing plays.
    #expect(C.mustReplay(walkClip: true, playing: nil, mini: false, stillOnly: false, animationsAllowed: true))
    // Still playing: leave it alone (a restart would show a jump).
    #expect(!C.mustReplay(walkClip: true, playing: "running-left", mini: false, stillOnly: false, animationsAllowed: true))
    // No walk, Mini (draws no clip), Reduce Motion or a hidden panel: nothing to restart.
    #expect(!C.mustReplay(walkClip: false, playing: nil, mini: false, stillOnly: false, animationsAllowed: true))
    #expect(!C.mustReplay(walkClip: true, playing: nil, mini: true, stillOnly: false, animationsAllowed: true))
    #expect(!C.mustReplay(walkClip: true, playing: nil, mini: false, stillOnly: true, animationsAllowed: true))
    #expect(!C.mustReplay(walkClip: true, playing: nil, mini: false, stillOnly: false, animationsAllowed: false))
  }
}
