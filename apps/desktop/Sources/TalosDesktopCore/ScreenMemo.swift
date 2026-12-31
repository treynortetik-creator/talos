import Foundation

/// The last answers of one screen reader. The readers ask for the same quiet screens again at every tick, several times over, and what they
/// answer depends on the rows alone: the same rows, byte for byte, are answered from here. A row that differs in one byte is read anew, so a
/// change on a screen is seen at the same look as before.
final class ScreenMemo<Answer: Sendable>: @unchecked Sendable {
  /// Some screens for each session, the parts of them that one reader hands another included.
  private static var kept: Int { 64 }
  private let lock = NSLock()
  /// A screen nobody asked for this long is forgotten: the text of a closed thread does not stay.
  private static var forgetAfter: Duration { .seconds(60) }
  /// The one used last stands at the end.
  private var entries: [(rows: [String], region: Int, answer: Answer, used: ContinuousClock.Instant)] = []

  /// `read` runs outside the lock: readers ask each other.
  func answer(_ rows: [String], region: Int = 0, _ read: () -> Answer) -> Answer {
    let now = ContinuousClock.now
    let known: Answer? = lock.withLock {
      while let first = entries.first, now - first.used > Self.forgetAfter { entries.removeFirst() }
      guard let i = entries.lastIndex(where: { $0.region == region && Self.same($0.rows, rows) }) else { return nil }
      var e = entries.remove(at: i)
      e.used = now
      entries.append(e)
      return e.answer
    }
    if let known { return known }
    let new = read()
    lock.withLock {
      if entries.count >= Self.kept { entries.removeFirst() }
      entries.append((rows, region, new, now))
    }
    return new
  }

  /// Byte for byte: `==` also takes two spellings of one letter for the same, which the readers tell apart (`ExactText`).
  private static func same(_ a: [String], _ b: [String]) -> Bool {
    a.count == b.count && zip(a, b).allSatisfy { $0.utf8.count == $1.utf8.count && $0.utf8.elementsEqual($1.utf8) }
  }
}
