import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Terminal prompts in a worker's pane reach the owner (Option C smoke O5): the worker is flagged needs-you, its thread gets
/// one plain line, and a pointer held back by the owner's draft says so. Real private tmux server; a fake home folder; the owner's
/// tmux, Claude config and bridge are never touched. The screens are REAL Claude Code 2.1.318 captures (Fixtures/real-2.1.318)
/// printed by `worker-real.sh`; `worker-trust.sh` is hand-drawn (SYNTHETIC) and used only for a login dialog and a flapping one.
final class NoticeLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [(thread: String, text: String)] = []
  /// What every post comes to: `.failed` is a clear refusal, `.unknown` a timeout (it may have been sent).
  var outcome: PostOutcome = .sent
  /// How long a post takes before it answers.
  var delay: Double = 0
  func post(_ thread: String, _ text: String) -> PostOutcome {
    lock.withLock { items.append((thread, text)) }
    if delay > 0 { usleep(UInt32(delay * 1_000_000)) }
    return outcome
  }
  var all: [(thread: String, text: String)] { lock.withLock { items } }
}

extension WorkerRig {
  /// The owner pressing Enter in a worker's pane.
  func ownerPressesEnter(_ id: String) {
    #expect(tmuxCmd(["send-keys", "-t", "=t-\(id):", "Enter"]).ok)
  }

  func trackNotices(_ log: NoticeLog, retry: Double = 0.1, dialogLimit: Double = 900, on m: WorkerManager? = nil) {
    let m = m ?? mgr!
    m.postNotice = { log.post($0, $1) }
    m.tune {
      $0.noticeRetry = retry
      $0.dialogLimit = dialogLimit
      $0.dialogSettle = 0.5  // a running worker's dialog counts after the screen holds still (5 s in the app)
      $0.cardAckWait = 0  // these tests are about the line the Mac posts; no bridge mints a card here (NeedsYouTests wait for one)
    }
  }
}

@Suite("Worker dialogs reach the owner", .enabled(if: Rig.hasTmux))
struct WorkerDialogTests {

  /// R1-5, R2-3, R2-5: the owner's draft in the REAL input box (`❯` + U+00A0) holds the pointer with no client attached; after
  /// the wait the worker shows Needs you and the thread is told nothing; clearing the box lets the pointer go.
  @Test func aRealDraftHoldsThePointerShowsNeedsYouAndSaysNothingThenReleases() throws {
    let clear = TestTemp.base + "clr-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(
      scenario: "worker-real.sh",
      extraEnv: ["FAKE_REAL_START": "draft", "FAKE_REAL_SWITCH": clear, "FAKE_REAL_THEN": "empty-input"])
    defer {
      r.teardown()
      unlink(clear)
    }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.draftNoticeAfter = 1.5 }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "unsent text" }, "\(r.mgr.needsYou())")
    r.ticksPass()
    #expect(r.typedLines.isEmpty, "typed onto a draft: \(r.typedLines)")
    #expect(r.tmuxCmd(["list-clients"]).out.isEmpty, "no client was attached")
    #expect(log.all.isEmpty, "a held draft says nothing in the thread (the hub's deadline is 10 minutes): \(log.all)")
    FileManager.default.createFile(atPath: clear, contents: nil)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the pointer goes once the box is clear")
    #expect(r.wait(5) { r.mgr.needsYou().isEmpty })
  }
}
