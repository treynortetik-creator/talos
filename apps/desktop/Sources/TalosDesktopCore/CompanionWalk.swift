import CoreGraphics
import Foundation

/// The two walks along his line, Rounds and the short wander, and the decisions the controller takes about them. They are plain
/// functions of plain values so a test can check them without a window.
public enum CompanionWalkKind: Equatable, Sendable {
  case rounds, wander

  /// How far out the walk goes, in points.
  public var reach: CGFloat { self == .wander ? CompanionPlacement.wanderReach : CompanionPlacement.roundsReach }

  /// The walk the model asked for, if one may start: none while a walk is under way, and Rounds win over a wander.
  public static func requested(roundsDue: Bool, wanderDue: Bool, walking: Bool) -> CompanionWalkKind? {
    if walking { return nil }
    if roundsDue { return .rounds }
    return wanderDue ? .wander : nil
  }

  /// A walk starts only where he can be seen: the next recompute would cut it short, and nobody would watch it.
  public func mayStart(visible: Bool) -> Bool { visible }
}

/// The timetable of one walk: the legs, how long each takes and where he is at any moment. One start instant drives everything: the
/// window's motion, the running clip and the turn all read their times from here, so they cannot drift apart. Plain values, so a
/// test can check the numbers without a window.
public struct CompanionWalkPlan: Equatable, Sendable {
  /// Ground speed of a walk, in points per second.
  public static let speed: CGFloat = 48
  /// The pointer check's rate during a walk: the only repeating timer a walk has.
  public static let checkInterval: TimeInterval = 1.0 / 6.0
  /// A walk, its get-up delay aside, may not last longer than this.
  public static let ceiling: TimeInterval = 8

  public struct Leg: Equatable, Sendable {
    public var fromX: CGFloat
    public var toX: CGFloat
    /// Seconds after the walk's start instant.
    public var start: TimeInterval
    public var duration: TimeInterval
    public var end: TimeInterval { start + duration }
    public var facingRight: Bool { toX >= fromX }
  }

  public let legs: [Leg]

  /// `places` is what `CompanionPlacement.roundsPath` returned: each entry is where a leg ends, the first leg starting at `homeX`.
  public init(homeX: CGFloat, places: [CGFloat]) {
    var legs: [Leg] = []
    var from = homeX
    var t: TimeInterval = 0
    for x in places where x != from {
      let d = Double(abs(x - from) / Self.speed)
      legs.append(Leg(fromX: from, toX: x, start: t, duration: d))
      t += d
      from = x
    }
    self.legs = legs
  }

  public var total: TimeInterval { legs.last?.end ?? 0 }

  /// The leg running at `elapsed` seconds, nil once the walk is over.
  public func legIndex(at elapsed: TimeInterval) -> Int? {
    legs.firstIndex { elapsed < $0.end }
  }

  /// Where he is at `elapsed` seconds (the straight line each leg's linear motion draws).
  public func x(at elapsed: TimeInterval) -> CGFloat {
    guard let i = legIndex(at: elapsed) else { return legs.last?.toX ?? 0 }
    let l = legs[i]
    let f = CGFloat(max(0, min(1, (elapsed - l.start) / l.duration)))
    return l.fromX + (l.toX - l.fromX) * f
  }

  /// Where he is shown at `elapsed` while leg `i` is the one on screen: never past that leg's end. A leg's slide stops at its end and
  /// its clip is swapped by a timer that may fire a few ms late; in that gap he stands at the turn, facing the way he came.
  public func x(at elapsed: TimeInterval, onLeg i: Int) -> CGFloat {
    guard legs.indices.contains(i) else { return x(at: elapsed) }
    return x(at: min(elapsed, legs[i].end))
  }

  /// Whether the pointer is within `margin` of where he is at `elapsed`. His place is the plan's, never the panel's: during a walk
  /// the panel spans the whole path.
  public func pointerIsNear(_ pointer: CGPoint, at elapsed: TimeInterval, y: CGFloat, size: CGSize, margin: CGFloat = 60) -> Bool {
    CGRect(origin: CGPoint(x: x(at: elapsed), y: y), size: size).insetBy(dx: -margin, dy: -margin).contains(pointer)
  }

  /// The cell of a looping clip showing `elapsed` seconds after the clip (re)started, from the clip's own per-cell milliseconds.
  public static func cell(at elapsed: TimeInterval, cellMs: [Int]) -> Int {
    let total = cellMs.reduce(0, +)
    guard total > 0, elapsed >= 0 else { return 0 }
    var t = (elapsed * 1000).truncatingRemainder(dividingBy: Double(total))
    for (i, ms) in cellMs.enumerated() {
      if t < Double(ms) { return i }
      t -= Double(ms)
    }
    return cellMs.count - 1
  }
}

/// Whether the running clip of a walk has to be started again. The sprite view drops every clip on any redraw that is not the model's
/// (an occlusion change, an art reload) and does not replay one with the same sequence number, so a walk whose panel was just
/// widened would slide in a still pose until the turn started the next clip.
public enum CompanionWalkClip {
  public static func mustReplay(walkClip: Bool, playing: String?, mini: Bool, stillOnly: Bool, animationsAllowed: Bool) -> Bool {
    walkClip && playing == nil && !mini && !stillOnly && animationsAllowed
  }
}
