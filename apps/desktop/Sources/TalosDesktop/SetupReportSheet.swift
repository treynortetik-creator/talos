import AppKit
import TalosDesktopCore

/// "Report a bug" on a setup stop, where no Talos window exists yet to report from: a small sheet that says what to send and where it is,
/// with Copy for the log's path, Show for the file, and the Talos window (which has the Report a bug button) when there is one.
@MainActor
enum SetupReportSheet {
  static func present(talosWindow: Bool, openTalos: @escaping () -> Void) {
    let path = DesktopLog.path
    let alert = NSAlert()
    alert.messageText = SetupFailure.reportTitle
    alert.informativeText = SetupFailure.reportBody(logPath: path, talosWindow: talosWindow)
    alert.addButton(withTitle: SetupFailure.reportCopyPath)
    alert.addButton(withTitle: SetupFailure.reportShowFile)
    if talosWindow { alert.addButton(withTitle: SetupFailure.reportOpenTalos) }
    alert.addButton(withTitle: SetupFailure.reportClose)
    switch alert.runModal() {
    case .alertFirstButtonReturn:
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(path, forType: .string)
    case .alertSecondButtonReturn:
      if FileManager.default.fileExists(atPath: path) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
      } else {
        NSWorkspace.shared.open(URL(fileURLWithPath: (path as NSString).deletingLastPathComponent))
      }
    case .alertThirdButtonReturn where talosWindow: openTalos()
    default: break
    }
  }
}
