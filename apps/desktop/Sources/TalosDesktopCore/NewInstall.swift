import Foundation

/// Whether this launch is a NEW install (#301): the owner has no `desktop.json` and no `supervisor.json` in the app's Talos home.
/// An owner who ran the CLI install before the app has a `supervisor.json`, so that is an upgrade and keeps today's runtime.
/// Pure: the two paths come in, so the rule is tested on temp folders and the view makes no file calls of its own.
public enum NewInstall {
  public static func isNew(desktopJson: String, supervisorJson: String) -> Bool {
    !FileManager.default.fileExists(atPath: desktopJson) && !FileManager.default.fileExists(atPath: supervisorJson)
  }
}
