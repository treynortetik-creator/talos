import Foundation

/// Whether this launch is a NEW install (#301, #1362): there is no `desktop.json`, and the app's Talos home holds no `supervisor.json`
/// that THIS app stamped. A `supervisor.json` left by an old install or by the CLI kit is not an upgrade: with it the first setup used to
/// skip `sdk_default`, and Main went down the tmux path (and, with the bundled tmux crashing, nowhere). Only a file carrying the app's own
/// `setup_by` stamp (`SetupStamp`) says "this app has set this home up before" and keeps today's runtime.
/// Pure: the paths come in, so the rule is tested on temp folders and the view makes no file calls of its own.
public enum NewInstall {
  public static func isNew(desktopJson: String, supervisorJson: String) -> Bool {
    !FileManager.default.fileExists(atPath: desktopJson) && !supervisorIsOurs(atPath: supervisorJson)
  }

  /// A readable supervisor.json with a valid `setup_by` stamp. No file, text that is not JSON and a mangled stamp are not.
  public static func supervisorIsOurs(atPath path: String) -> Bool {
    if case .valid = SetupStamp.read(FileManager.default.contents(atPath: path)) { return true }
    return false
  }
}
