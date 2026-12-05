import Foundation
import TalosDesktopCore

/// `~/Library/Logs/Talos/desktop.log`: one line per CHANGE of the Terminal screen's tab state, for finding out on an installed app
/// why the tabs are not there. Booleans and counts only: never a thread name, a thread id or any screen text.
enum DesktopLog {
  static let path = NSHomeDirectory() + "/Library/Logs/Talos/desktop.log"
  /// Tests: write somewhere else.
  nonisolated(unsafe) static var pathOverride: String?
  private static let lock = NSLock()
  nonisolated(unsafe) private static var lastTabs: String?

  /// Logs `terminal-tabs: <state>` when `state` differs from the last one logged. Nothing is thrown: a log that cannot be
  /// written must never get in the way of the screen.
  static func tabs(_ state: String) {
    lock.withLock {
      guard state != lastTabs else { return }
      lastTabs = state
      append("\(ISO8601DateFormatter().string(from: Date())) terminal-tabs: \(state)\n")
    }
  }

  nonisolated(unsafe) private static var lastScreen: String?

  /// Logs `screen-socket: <state>` when it differs from the last one logged: whether the screen helper's socket is up, and why
  /// not. Paths and error text only, never a request.
  static func screen(_ state: String) {
    lock.withLock {
      guard state != lastScreen else { return }
      lastScreen = state
      append("\(ISO8601DateFormatter().string(from: Date())) screen-socket: \(state)\n")
    }
  }

  /// Logs one line of the remote shell's own: that one opened or closed, and why, or that an open was refused and at which check. Fixed words
  /// only; never a byte of what was typed or printed (`RemoteShellHost` never hands one over).
  static func remoteShell(_ line: String) {
    lock.withLock { append("\(ISO8601DateFormatter().string(from: Date())) \(line)\n") }
  }

  /// One line of the setup's own: what an installer or updater said, for finding out why a step failed. Never shown to the owner.
  static func setup(_ line: String) {
    let oneLine = line.split(whereSeparator: \.isNewline).joined(separator: " | ")
    lock.withLock { append("\(ISO8601DateFormatter().string(from: Date())) setup: \(String(oneLine.prefix(600)))\n") }
  }

  /// One line about joining a server: that it started, and how it ended, in a few words. The invite code is taken out of every line.
  static func join(_ line: String) {
    let oneLine = line.split(whereSeparator: \.isNewline).joined(separator: " | ")
    lock.withLock { append("\(ISO8601DateFormatter().string(from: Date())) \(String(JoinRedact.text(oneLine).prefix(300)))\n") }
  }

  static func resetForTest() {
    lock.withLock {
      lastTabs = nil
      lastScreen = nil
    }
  }

  private static func append(_ line: String) {
    let file = pathOverride ?? path
    try? FileManager.default.createDirectory(atPath: (file as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    let fd = open(file, O_WRONLY | O_CREAT | O_APPEND, 0o600)
    guard fd >= 0 else { return }
    _ = line.withCString { write(fd, $0, strlen($0)) }
    close(fd)
  }
}
