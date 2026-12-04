import Foundation

/// Claude Code too old or missing: what the app does about it. Pure. The processes are `ClaudeUpgrader` (TalosSupervisor).
/// The minimum is the one constant the Talos code holds: `CLAUDE_CODE_MIN_VERSION` in `packages/protocol/src/session.ts`, read from the
/// app's clone the way install.sh reads it. There is no copy of it here.
public enum ClaudeCodeUpgrade {
  /// The number in `export const CLAUDE_CODE_MIN_VERSION = '2.1.304'`; nil when the line is not there.
  public static func minimum(fromSessionSource text: String) -> String? {
    guard let r = text.range(of: #"CLAUDE_CODE_MIN_VERSION = '[0-9]+(\.[0-9]+){0,2}'"#, options: .regularExpression) else { return nil }
    let line = text[r]
    guard let a = line.firstIndex(of: "'"), let b = line.lastIndex(of: "'"), a < b else { return nil }
    return String(line[line.index(after: a)..<b])
  }

  /// The minimum for the Talos clone at `cloneRoot`: the protocol's floor, the same constant install.sh reads.
  public static func minimum(cloneRoot: String) -> String? {
    (try? String(contentsOfFile: cloneRoot + "/packages/protocol/src/session.ts", encoding: .utf8)).flatMap { minimum(fromSessionSource: $0) }
  }

  /// `version` is lower than `minimum`, number by number (a missing part is 0). nil when either is not a version.
  public static func isOlder(_ version: String, than minimum: String) -> Bool? {
    func parts(_ s: String) -> [Int]? {
      let p = s.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
      guard !p.isEmpty, p.allSatisfy({ $0 != nil }) else { return nil }
      return p.map { $0! }
    }
    guard let a = parts(version), let b = parts(minimum) else { return nil }
    for i in 0..<max(a.count, b.count) {
      let x = i < a.count ? a[i] : 0
      let y = i < b.count ? b[i] : 0
      if x != y { return x < y }
    }
    return false
  }

  public enum Plan: Equatable, Sendable {
    /// Claude Code is there and new enough.
    case nothing
    /// There, but too old (or its version cannot be read): that same program's `claude update`.
    case update
    /// Not there: Anthropic's installer.
    case install
  }

  /// A minimum that could not be read never gets here: the caller fails with `minimumUnreadable` first.
  public static func plan(found: Bool, version: String?, minimum: String) -> Plan {
    guard found else { return .install }
    guard let version, let old = isOlder(version, than: minimum) else { return .update }
    return old ? .update : .nothing
  }

  // MARK: what the owner reads (no Terminal, no commands: a plain sentence, then the button)

  public static func updating(from v: String?, minimum: String) -> String {
    "Updating Claude Code" + (v.map { " (\($0) is older than the \(minimum) Talos needs)" } ?? "") + "\u{2026}"
  }
  public static let installing = "Installing Claude Code\u{2026}"
  /// The one way out when Retry does not help: the bug report in the Talos window. Never a page that sends the owner to a terminal.
  public static let lastResort = "If it keeps failing, use Report a bug in the Talos window."
  public static func stillOld(_ v: String, minimum: String) -> String {
    "Claude Code is version \(v) and Talos needs \(minimum) or newer. Talos tried to update it and could not. Press Retry. \(lastResort)"
  }
  /// Both the update and the installer failed (what each said is in the log, never on screen).
  public static let failed = "Talos couldn't update Claude Code on its own. Press Retry. \(lastResort)"
  /// The version Talos needs could not be read from its own code, so nothing was judged and nothing was changed.
  public static let minimumUnreadable =
    "Talos couldn't read which version of Claude Code it needs, so it changed nothing. Press Retry. \(lastResort)"
}
