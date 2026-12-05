import Foundation
import TalosDesktopCore

/// The panes of the app's tmux server, read with ONE launch (`list-panes -a`) and shared by everything that watches them: Main's host poll and
/// the thread-session supervisor. Every launch of tmux costs CPU and an antivirus scan, and asking about each session once a second took
/// three launches per session per second.
///
/// A reading is kept for as long as its reader allows (`maxAge`), and dropped the moment the app sends tmux anything that is not a read
/// (a start, a stop, a key): no decision rests on a pane as it was before the app changed it. A read that fails says nothing about any
/// session (`Read.table` is nil) and never that one is gone; it is not kept.
final class TmuxPaneTable: @unchecked Sendable {
  struct Read {
    /// nil when the launch failed or timed out.
    var table: TmuxCommands.PaneTable?
    var result: RunResult
    fileprivate var at: Double
  }

  private static let registryLock = NSLock()
  nonisolated(unsafe) private static var registry: [String: TmuxPaneTable] = [:]

  /// The one table of a socket, whoever asks: the host and the workers of one app name the same socket.
  static func shared(socket: String) -> TmuxPaneTable {
    registryLock.withLock {
      if let t = registry[socket] { return t }
      let t = TmuxPaneTable()
      registry[socket] = t
      return t
    }
  }

  private let readLock = NSLock()  // one launch at a time: a second asker waits for it and takes its answer
  private let lock = NSLock()
  private var last: Read?
  private var generation = 0

  private static func clock() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

  /// The reading no older than `maxAge` seconds (0: always a fresh one), or a new one made by `run` (the `listAllPanes` launch).
  func read(maxAge: Double, run: () -> RunResult) -> Read {
    readLock.lock()
    defer { readLock.unlock() }
    let (kept, started) = lock.withLock { (last, generation) }
    if maxAge > 0, let kept, Self.clock() - kept.at <= maxAge { return kept }
    let result = run()
    let fresh = Read(
      table: result.ok && !result.timedOut ? TmuxCommands.parsePaneTable(result.out) : nil, result: result, at: Self.clock())
    // a send that began while this launch ran may have changed what it saw: the answer is used, not kept. A launch that failed is not
    // kept either: the next asker tries again (a refusal costs one launch; a hang is held for the tick by the supervisor itself)
    lock.withLock { if generation == started, fresh.table != nil { last = fresh } }
    return fresh
  }

  /// The table of a reading no older than `maxAge` seconds, if there is one and it worked. Never launches anything.
  func peek(maxAge: Double) -> TmuxCommands.PaneTable? {
    lock.withLock {
      guard let last, let table = last.table, Self.clock() - last.at <= maxAge else { return nil }
      return table
    }
  }

  /// Something that is not a read was sent to tmux: the next read asks again.
  func invalidate() {
    lock.withLock {
      generation += 1
      last = nil
    }
  }
}
