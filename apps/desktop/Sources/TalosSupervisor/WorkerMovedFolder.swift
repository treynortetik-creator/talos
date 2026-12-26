import Foundation
import TalosDesktopCore

/// A parked thread whose folder was changed. Split out of `WorkerManager` to keep that file under the size limit.
extension WorkerManager {
  /// A thread parked in one folder and set to another: its conversation lives under the folder it ran in, so a start in the new folder
  /// resuming that id finds nothing. It is a new conversation, as a live thread's folder change already makes (`checkLaunchChanges`); the
  /// old id goes to the history (`previous_ids`) and the thread is told once (`folderChangeTo`, `noteLaunch`). True when the id was retired.
  func retireConversationOfMovedFolder(_ id: String, _ r: inout Runtime, cwd: String, project: String? = nil) -> Bool {
    // nor does a project go on with an agent's thread's conversation, or the other way round
    guard r.entry.session_id != nil, let was = lastFolder(id), was != cwd || LaunchChange.kindMoved(r.entry.launched, project: project) else { return false }
    audit("worker_folder_moved thread=\(id) new_conversation=1")
    r.entry.retireSessionId()
    rt[id]?.entry.retireSessionId()
    let to = was == cwd ? nil : cwd
    r.folderChangeTo = to
    rt[id]?.folderChangeTo = to
    return true
  }
}
