import Foundation

/// The launch catch-up's way past a thread session that has looked "busy" for a day (#1484): a draft nobody finished, a key from a client
/// nobody closed, or a busy read on a pane that no longer changes. A live turn rewrites its pane within the busy window (15 s), so a pane
/// that has not changed for `AutoUpdate.catchupStaleHold` (30 minutes, about 120 times that) with no key in an attached client for as long
/// is not in use. The ordinary update never asks (`updateQuiet(staleAfter: nil)`), and what asks the owner or runs a turn never goes stale.
struct StaleHold {
  /// What the pane showed when the hold was first seen on it.
  var content: Int
  /// Awake clock.
  var since: Double
  var said = false
}

extension WorkerManager {
  /// A hold of a draft, keys or a busy read, seen at this look: true (quiet) once it has held on the same pane for `limit` with no key for
  /// as long, said once per hold; false while it has not. The pane changing starts the count again.
  func staleHoldFellThrough(_ id: String, why: String, rows: [String], lastKey: Double?, now t: Double, limit: Double) -> Bool {
    let content = rows.joined(separator: "\n").hashValue
    let w = awake()
    var hold = rt[id]?.staleHold
    if hold?.content != content { hold = StaleHold(content: content, since: w) }
    guard var h = hold else { return false }
    let age = w - h.since
    let keyed = lastKey.map { t - $0 < limit } ?? false
    guard age >= limit, !keyed else {
      rt[id]?.staleHold = h
      return false
    }
    if !h.said {
      h.said = true
      audit("catchup_hold_fell_through id=\(id) why=\(why) age_s=\(Int(age))")
    }
    rt[id]?.staleHold = h
    return true
  }
}
