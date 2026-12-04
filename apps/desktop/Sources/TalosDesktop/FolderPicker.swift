import AppKit
import TalosDesktopCore

/// The one folder picker for the agent's folder (a folder is picked, never typed or pasted). Opens at the current folder when it exists.
@MainActor
enum FolderPicker {
  static func choose(startingAt current: String, message: String = "Choose the agent's folder") -> String? {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.allowsMultipleSelection = false
    panel.prompt = "Choose"
    panel.message = message
    let start = PathUtil.expandTilde(current, home: NSHomeDirectory())
    if FileManager.default.fileExists(atPath: start) { panel.directoryURL = URL(fileURLWithPath: start) }
    guard panel.runModal() == .OK, let url = panel.url else { return nil }
    return url.path
  }
}
