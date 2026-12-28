import Foundation

/// How far Claude's own download has come, for the setup's page: bytes that are on this Mac, never a guess.
public struct ClaudeLoad: Equatable, Sendable {
  public var bytes: DownloadProgress
  /// Seconds to go at the speed of the last half minute; nil until that is known.
  public var left: Double?
  /// Part of it was on this Mac before. Claude's installer can't go on from there, so it began at the start.
  public var again: Bool

  public init(bytes: DownloadProgress, left: Double? = nil, again: Bool = false) {
    (self.bytes, self.left, self.again) = (bytes, left, again)
  }

  /// All of it is here; the installer unpacks and sets it up, which has no number.
  public var loaded: Bool { bytes.fraction == 1 }

  public var line: String {
    if loaded { return "Claude is loaded and is being set up. This can take a few minutes." }
    let mb = { (n: Int) in (n + 500_000) / 1_000_000 }
    let size = bytes.total.map { "\(mb(bytes.received)) of \(mb($0)) MB" } ?? "\(mb(bytes.received)) MB so far"
    return "Loading Claude: \(size)." + (timeLeft.map { " " + $0 } ?? "") + (again ? " It had to start again from the beginning." : "")
  }

  public var timeLeft: String? {
    guard let left, !loaded else { return nil }
    if left < 45 { return "Less than a minute left." }
    let minutes = Int((left / 60).rounded())
    return minutes <= 1 ? "About 1 minute left." : "About \(minutes) minutes left."
  }

  /// Claude's turn on the line, before Talos's own code. It ends with the installer, and early when nothing arrives any more: the code's
  /// download then finds out, and says, that the line is gone.
  public struct Turn: Sendable {
    /// Seconds without a new byte, and the most the setting up may take: it loads too, but has no number.
    static let quiet = 10.0
    static let settingUp = 180.0
    private var on = false
    private var grewAt = 0.0
    private var last: DownloadProgress?
    private var loaded = false
    public init() {}

    public mutating func began(now: Double) { (on, grewAt, last, loaded) = (true, now, nil, false) }
    public mutating func over() { on = false }
    public mutating func heard(_ l: ClaudeLoad?, now: Double) {
      guard let l, l.bytes != last else { return }
      (last, loaded, grewAt) = (l.bytes, l.loaded, now)
    }
    public func goesOn(now: Double) -> Bool { on && now - grewAt < (loaded ? Self.settingUp : Self.quiet) }
  }

  /// The speed of the last half minute.
  public struct Meter: Sendable {
    private var seen: [(at: Double, bytes: Int)] = []
    public init() {}

    /// Seconds left after `p` at `now`; nil in the first five seconds, while nothing arrives, and without a size.
    public mutating func left(_ p: DownloadProgress, now: Double) -> Double? {
      if let last = seen.last, p.received < last.bytes { seen = [] }
      seen.append((now, p.received))
      seen.removeAll { now - $0.at > 30 }
      guard let total = p.total, let first = seen.first, now - first.at >= 5, p.received > first.bytes else { return nil }
      return Double(max(0, total - p.received)) * (now - first.at) / Double(p.received - first.bytes)
    }
  }
}
