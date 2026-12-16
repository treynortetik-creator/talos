import Foundation

/// Says a refused key once per change of state, not once per tick (issue 1586). A pointer the guard refuses for a reason that will not
/// change by itself (a row under the box) is looked at again every tick, which is right (the look is how a change is found, and the
/// deaf-thread alarm counts it), but the audit line for the same refusal (same fields: the thread or session, the intent, the reason)
/// said once is enough. The repeats are counted and told with the line that ends the run: a key going, or a different refusal.
public struct RefusalLog: Sendable {
  /// One audit line to write: an event name and its fields (`count` is added to the closing line).
  public struct Say: Equatable, Sendable {
    public let event: String
    public let fields: [String: String]
  }

  public private(set) var current: [String: String]?
  /// Repeats not yet said (since the last line of this run).
  public private(set) var repeats = 0
  /// Refusals in this run, the first included.
  private var ticks = 0
  /// A refusal that never ends is not silent: every this many refusals a `still=1` summary says the count so far (about 10 minutes of ticks).
  public static let summaryEvery = 600

  public init() {}

  /// The guard refused a key, `fields` naming it (thread or session, intent, why). Returns the lines to write, in order.
  public mutating func refused(_ fields: [String: String]) -> [Say] {
    if fields == current {
      repeats += 1
      ticks += 1
      guard ticks % Self.summaryEvery == 0 else { return [] }
      defer { repeats = 0 }
      return [Say(event: "key_refused_repeats", fields: fields.merging(["count": String(repeats), "still": "1"]) { $1 })]
    }
    let closing = endRun()
    current = fields
    ticks = 1
    return closing + [Say(event: "key_refused", fields: fields)]
  }

  /// A key was allowed, or the episode ended (the pointer settled, the thread went, Main restarted): a refusal run in progress is over.
  /// Returns its closing line, if it had repeats.
  public mutating func allowed() -> [Say] { endRun() }

  private mutating func endRun() -> [Say] {
    defer {
      current = nil
      repeats = 0
      ticks = 0
    }
    guard let f = current, repeats > 0 else { return [] }
    return [Say(event: "key_refused_repeats", fields: f.merging(["count": String(repeats)]) { $1 })]
  }
}
