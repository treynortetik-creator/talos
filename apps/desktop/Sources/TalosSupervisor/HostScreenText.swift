import Foundation

/// What the Terminals window shows for the owned-pty host (the Mac with no tmux 3.2+).
public enum HostScreenText {
  public static let nothingYet = "(no agent session yet: Menu → Start your agent)"

  public static func shown(rows: [String], lastExit: ExitInfo?) -> String {
    if !rows.isEmpty { return rows.joined(separator: "\n") }
    // A new run has drawn nothing yet. A run that just ended is the reason, so its last screen and how it ended are shown, not a blank.
    guard let exit = lastExit else { return nothingYet }
    let how = exit.code.map { "exited with code \($0)" } ?? "ended (stopped by a signal)"
    let seen = exit.lastRows.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
    return (seen + [(seen.isEmpty ? "" : "\n") + "[The agent \(how)" + (seen.isEmpty ? " and printed nothing" : "") + ".]"])
      .joined(separator: "\n")
  }

  /// The menu's tail for an agent line that says "starting" or "restarting" right after a run that did not end well: why it is again.
  /// Empty for a first start and for a clean exit (code 0).
  public static func menuTail(lastExit: ExitInfo?) -> String {
    guard let exit = lastExit, exit.code != 0 else { return "" }
    return exit.code.map { " · last run exited with code \($0)" } ?? " · last run was stopped"
  }
}
