import Foundation
import TalosDesktopCore

extension Supervisor {
  /// Sets `sdk_default` in desktop.json: the toggle's write and the phone's hand-off both come here. It runs on the supervisor's queue, so it never
  /// overlaps `saveConfig`, and it writes this one key and nothing else of the config (`SdkDefault.write`): the file is the one truth for the switch,
  /// and the app's saves of its other settings never carry a copy of it. Refused, like every write of desktop.json, while the file could not be read
  /// when the app opened. `then` gets what happened, on the supervisor's queue.
  public func setSdkDefault(_ on: Bool, then: (@Sendable (SdkDefault.WriteResult) -> Void)? = nil) {
    q.async {
      guard !self.configUnreadable else {
        self.audit("config_unreadable_refused", ["what": "sdk_default"])
        then?(.unreadable)
        return
      }
      let result = SdkDefault.write(on, atPath: self.options.configPath)
      if result == .failed { self.audit("config_save_failed", [:]) }
      then?(result)
    }
  }
}
