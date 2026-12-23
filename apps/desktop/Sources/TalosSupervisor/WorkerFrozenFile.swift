import Foundation
import TalosDesktopCore

/// What the supervisor does while workers.json is there and cannot be read (WorkersFileRead.swift). Only a file confirmed missing, or a
/// zero-byte one, starts an empty list; anything else freezes it: nothing is adopted, written, started or stopped, and the file is read
/// again each beat. The owner is told once, in the default thread; a good read forgets that, so a later break is told again.
struct FrozenFile {
  /// Beats in a row the file read as zero bytes.
  var emptyBeats = 0
  /// The thread the owner was told in (nil until a freeze names one).
  var thread: String?
  /// The one line to the owner (WorkerNotices.swift `deliverNotice`); reset by every good read.
  var notice = WorkerManager.NoticeState()
}

extension WorkerManager {
  static let fileNoticeKind = WorkersFileRead.fileNoticeId

  /// The file as this beat finds it. Zero bytes is no file, with one guard: once frozen it must read empty on 2 beats in a row, because an
  /// editor that truncates and then writes is empty for a moment, and an empty list written then would replace the fix being saved.
  func readWorkersFile() -> WorkersFileRead.Outcome {
    switch WorkersFileRead.look(atPath: workersJson) {
    case .missing:
      frozen.emptyBeats = 0
      return .none
    case .empty:
      frozen.emptyBeats += 1
      return !fileRefused || frozen.emptyBeats >= 2 ? .none : .refused
    case .unreadable:
      frozen.emptyBeats = 0
      return .refused
    case .bytes(let d):
      frozen.emptyBeats = 0
      return WorkersFileRead.read(d)
    }
  }

  /// The file is there and cannot be read: said once to the owner and once in the log; read again next beat.
  func freezeOnUnreadableFile() {
    if !fileRefused {
      audit("workers_file_unreadable path=\"\(WorkerNotice.logValue(workersJson))\"")
      emit(.fileUnreadable)
    }
    fileRefused = true
    tellOwnerFileUnreadable()
  }

  /// The file read (or is confirmed missing): the freeze is over and the record of the line about it goes, on every good read, so a later
  /// break is told again even after a clean restart.
  func fileReadsAgain() {
    if fileRefused {
      audit("workers_file_readable path=\"\(WorkerNotice.logValue(workersJson))\"")
      emit(.fileReadable)
    }
    fileRefused = false
    forgetNoticeRecord(frozen.thread ?? notifyThread(), kind: Self.fileNoticeKind)
    frozen.notice.reset()  // a post still in flight answers a freeze that is over
    frozen.thread = nil
    frozen.emptyBeats = 0
  }

  private func notifyThread() -> String { lastSettings?.defaultThread ?? "general" }

  /// One line into the default thread through the worker-notice path (its record is kind `workers_file_unreadable`).
  private func tellOwnerFileUnreadable() {
    let thread = frozen.thread ?? notifyThread()
    frozen.thread = thread
    deliverNotice(
      thread: thread, kind: Self.fileNoticeKind, text: WorkersFileRead.fileNoticeText,
      slot: NoticeSlot(read: { $0.frozen.notice }, write: { $0.frozen.notice = $1 }))
  }

  /// A wake for a thread whose saved session was set aside as unreadable: nothing is done for it (the wake waits, unread, for the file to
  /// be fixed), and the log says why, once for the thread.
  func refuseSetAside(_ id: String) {
    guard refusedAside.insert(id).inserted else { return }
    audit("worker_start_refused thread=\(id) why=\"its saved session is set aside as unreadable\"")
  }
}
