import Foundation
import TalosDesktopCore

/// #1873: an attempt that is put back (the gate said no, or a turn began while the prepare ran) used to leave the window on "Getting ready for
/// Talos X" with a spinner, for work that was no longer running, and a window that is busy takes no new check. The status now says what is true.
extension AutoUpdater {
  /// A failure the owner has not seen yet stays until they act (as `publishWaiting` does).
  func sayPostponed(_ ready: Ready, why: String) {
    if case .failed = status { return }
    setStatus(.postponed(version: ready.manifest.version, why: why))
  }
}

extension AutoUpdater {
  /// A turn or the owner's typing began after the notice: `reasons` are what the look found.
  func sayPostponed(_ ready: Ready, reasons: [UpdateWaitReason]) {
    sayPostponed(ready, why: "Talos stopped because \(UpdateWaitReason.words(for: reasons.map(\.logToken)).clause).")
  }
}
