import Foundation

/// "Voice on this Mac (free, private)": the download, the voice picker and the sample are one pane in the Talos window (the web
/// app's Settings, Voice), shared with the phone and the browser. Mac Settings only has the row that opens it; there is no second
/// copy of the controls on the Mac.
public enum VoiceSettingsPage {
  /// The in-app path. It must stay a path the window accepts (`AppPath`), and the web app must have a page there.
  public static let path = "/settings/voice"
  public static let title = "Voice on this Mac (free, private)"
  public static let caption = "Read replies aloud with a voice made on this Mac. Free, and no account needed."

  public enum Plan: Equatable, Sendable {
    /// Show the Talos window and send it to the pane.
    case showPage(path: String)
    /// There is no relay address, so there is no window content to show: say so and open the place that sets one.
    case needsRelay(notice: String)
  }

  public static func plan(hasRelay: Bool) -> Plan {
    hasRelay ? .showPage(path: path) : .needsRelay(notice: noRelay)
  }

  public static let noRelay =
    "Voice settings are a page in the Talos window, and the window needs the address of your Talos server first. Add it in \(MacSettingsText.connectionPath)."
}
