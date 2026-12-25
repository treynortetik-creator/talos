import AppKit
import TalosDesktopCore

/// "Report a bug" on a setup stop, where no Talos window exists yet to report from: a small sheet that says what to send, with Show for
/// the file (the main button) and the Talos window (which has the Report a bug button) when there is one.
@MainActor
enum SetupReportSheet {
  static func present(talosWindow: Bool, openTalos: @escaping () -> Void) {
    let path = DesktopLog.path
    let alert = NSAlert()
    alert.messageText = SetupFailure.reportTitle
    alert.informativeText = SetupFailure.reportBody(talosWindow: talosWindow)
    alert.addButton(withTitle: SetupFailure.reportShowFile)
    if talosWindow { alert.addButton(withTitle: SetupFailure.reportOpenTalos) }
    alert.addButton(withTitle: SetupFailure.reportClose)
    switch alert.runModal() {
    case .alertFirstButtonReturn:
      if FileManager.default.fileExists(atPath: path) {
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
      } else {
        NSWorkspace.shared.open(URL(fileURLWithPath: (path as NSString).deletingLastPathComponent))
      }
    case .alertSecondButtonReturn where talosWindow: openTalos()
    default: break
    }
  }
}
