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

extension Supervisor {
  /// Setup's first save of desktop.json. `newInstall`: when the file is not there yet, it starts with `sdk_default: true`. The create and the
  /// write are ONE block on the supervisor's queue, so no other queued event runs between them and the first start reads sdk. A write that is
  /// not `.written` is audited (`sdk_default_new_install_failed`), never dropped.
  /// `appVersion`: the file this setup creates also gets the `setup_by` stamp (`SetupStamp`) in the same block. A file that was already there
  /// is never stamped: it was made by an earlier build, and stays as it is.
  public func createConfig(_ c: DesktopConfig, newInstall: Bool, appVersion: String? = nil) {
    q.async {
      // Judged on the queue, at the moment of the create: only the setup that really creates the file writes the switch.
      let fileMissing = !FileManager.default.fileExists(atPath: self.options.configPath)
      let creates = newInstall && fileMissing
      var c = c
      if creates { c.ownCheck = true }  // a new Mac starts with Talos's own settings protected; an older one is never switched on
      self.applyConfigLocked(c, createFile: true)
      if fileMissing, let appVersion, !self.configUnreadable {
        let stamped = SetupStamp.write(version: appVersion, atPath: self.options.configPath)
        if stamped != .written { self.audit("setup_stamp_failed", ["result": "\(stamped)"]) }
      }
      guard creates else { return }
      let result = self.configUnreadable ? SdkDefault.WriteResult.unreadable : SdkDefault.write(true, atPath: self.options.configPath)
      if result != .written { self.audit("sdk_default_new_install_failed", ["result": "\(result)"]) }
    }
  }
}
