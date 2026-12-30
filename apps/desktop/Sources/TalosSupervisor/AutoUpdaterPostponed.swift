import Foundation
import TalosDesktopCore

/// #1873: an attempt that is put back (the gate said no, or a turn began while the prepare ran) must change the status: a window left on
/// "Getting ready" takes no new check.
extension AutoUpdater {
  /// A failure the owner has not seen yet stays until they act (as `publishWaiting` does).
  func sayPostponed(_ ready: Ready, why: String) {
    if case .failed = status { return }
    setStatus(.postponed(version: ready.manifest.version, why: why))
  }

  /// A turn or the owner's typing began after the notice: `reasons` are what the look found.
  func sayPostponed(_ ready: Ready, reasons: [UpdateWaitReason]) {
    sayPostponed(ready, why: "Talos stopped because \(UpdateWaitReason.words(for: reasons.map(\.logToken)).clause).")
  }
}
