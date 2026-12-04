import Foundation
import TalosDesktopCore

/// `folder_claimed` is a moment, not a fault: the thread was refused because another session works in the folder it is set to, and it
/// is parked again, error cleared, as soon as that folder is free (the holder parked, or the owner moved the thread). The check is
/// always against the folder the thread is configured for NOW, with a start's own holder and family rules (`folderHolder`), never
/// against the folder its last session ran in: a thread moved into a busy folder must not look free because its OLD folder is.
extension WorkerManager {
  /// Every tick, before an owed pointer is handled. Settings not readable yet: nothing is decided (a thread is not freed on a guess).
  func freeFolderClaims(_ settings: DedicatedSettings, now t: Double) {
    for id in rt.keys.sorted() { freeFolderClaim(id, settings, now: t) }
  }

  /// One thread. True when it was refused for its folder and is parked now. Held, or not refused for its folder: nothing changes, nothing
  /// is said.
  @discardableResult
  func freeFolderClaim(_ id: String, _ settings: DedicatedSettings, now t: Double) -> Bool {
    guard let r = rt[id], r.entry.state == "failed", r.entry.error?.code == "folder_claimed", !r.adoptPending, let s = settings.threads[id]
    else { return false }
    if folderIsHeld(s, by: id, settings) { return false }
    rt[id]?.entry.state = "parked"
    rt[id]?.entry.error = nil
    rt[id]?.entry.parked_at = ISOTime.string(t)
    dirty = true
    publish()
    audit("worker_folder_free thread=\(id)")
    return true
  }
}
