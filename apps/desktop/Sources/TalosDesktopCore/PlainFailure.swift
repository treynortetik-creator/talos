import Foundation
import os

/// The exact cause of a failure whose sentence on screen is plain. One line in the Mac app's log (the file behind Advanced's "Show the Mac
/// app's log") and the same line in the Mac's own log (Console, subsystem app.talos.desktop).
public enum PlainFailure {
  /// Added to a sentence that has room for it.
  public static let whereLine = "The reason is in \(MacSettingsText.setupPath): \(MacSettingsNativeRow.appLog.title)."

  private static let file = OSAllocatedUnfairLock<String?>(initialState: nil)

  /// The Mac app's log. The app names it when it starts; until then (and in tests) only the Mac's own log gets the line.
  public static func use(logPath: String?) { file.withLock { $0 = logPath } }

  /// The last lines of this run of the app, for "Copy details" on a screen that failed.
  private static let kept = OSAllocatedUnfairLock(initialState: [(what: String, line: String)]())

  /// The newest five lines logged under one of `whats`, oldest first.
  public static func recent(_ whats: Set<String>) -> [String] {
    kept.withLock { $0.filter { whats.contains($0.what) }.suffix(5).map { "\($0.what): \($0.line)" } }
  }

  public static func log(_ what: String, _ cause: String) {
    let line = clean(cause)
    kept.withLock {
      $0.append((what: what, line: line))
      if $0.count > 40 { $0.removeFirst() }
    }
    Logger(subsystem: "app.talos.desktop", category: "failure").error("\(what, privacy: .public): \(line, privacy: .public)")
    file.withLock { path in
      guard let path else { return }
      let at = ISO8601DateFormatter().string(from: Date())
      append("\(at) app failed what=\(what.replacingOccurrences(of: " ", with: "_")) why=\(line)\n", to: path)
    }
  }

  /// One line of at most 400 characters without a terminal's color codes, web addresses (one can carry a key), the home folder or the Mac
  /// user's name.
  static func clean(_ cause: String, home: String = NSHomeDirectory(), user: String = NSUserName()) -> String {
    let one = cause.split(whereSeparator: \.isNewline).joined(separator: " ")
      .replacingOccurrences(of: "\u{1B}\\[[0-9;?]*[ -/]*[@-~]|\\p{Cc}", with: "", options: .regularExpression)
    let noAddress = one.replacingOccurrences(of: "[A-Za-z][A-Za-z0-9+.-]*://[^\\s\"'<>]+", with: "(address)", options: .regularExpression)
    return String(DetailsBlock.redact(noAddress, home: home, user: user).prefix(400))
  }

  /// An error as its codes, with the ones under it: "NSCocoaErrorDomain 640, NSPOSIXErrorDomain 28 (No space left on device)". Its own text
  /// is left out: it names the file, or the address it came from.
  public static func codes(_ error: any Error) -> String {
    var parts: [String] = []
    var next: NSError? = error as NSError
    while let e = next, parts.count < 4 {
      let words = e.domain == NSPOSIXErrorDomain ? " (\(String(cString: strerror(Int32(truncatingIfNeeded: e.code)))))" : ""
      parts.append("\(e.domain) \(e.code)\(words)")
      next = e.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return parts.joined(separator: ", ")
  }

  /// The last line a command printed: its error. What came before can be a list with the names of your devices.
  public static func lastLine(_ text: String) -> String {
    text.split(whereSeparator: \.isNewline).last { !$0.allSatisfy(\.isWhitespace) }.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
  }

  private static func append(_ line: String, to path: String) {
    try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    let fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0o600)
    guard fd >= 0 else { return }
    _ = line.withCString { write(fd, $0, strlen($0)) }
    close(fd)
  }
}
