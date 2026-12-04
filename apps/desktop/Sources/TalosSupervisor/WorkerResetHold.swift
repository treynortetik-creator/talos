import Foundation

/// The owner's reset of the background window ends the tmux server the thread sessions live on. While it runs, the manager's tick starts
/// and adopts nothing: a thread session started a moment before the signals would be started on the very server being ended. A lock read,
/// never the manager's queue (a tick can hold that for seconds, and the reset must not wait for it).
final class WorkerResetHold: @unchecked Sendable {
  private let lock = NSLock()
  private var on = false
  var isOn: Bool { lock.withLock { on } }
  func set(_ value: Bool) { lock.withLock { on = value } }
}

extension WorkerManager {
  /// `true` when a reset of the background window begins, `false` when it has ended.
  public func holdForReset(_ held: Bool) { resetHold.set(held) }
}
