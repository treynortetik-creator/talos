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

@Suite("Worker dialogs reach the owner", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerDialogTests {
  /// ITEM 2. A worker opens on the trust prompt: it stays up, is flagged needs-you, and its thread gets exactly one line that
  /// names the prompt and where to answer it. Nothing is typed into the dialog.
  @Test func aTrustPromptInAWorkerPaneIsNeedsYouWithExactlyOneNotice() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"OC Test","kind":"fixed","session":"dedicated"}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    r.mgr.tune { $0.readyTimeout = 2 }  // R2-1: waiting on a dialog must not run out the ready timer
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "trust this folder" }, "flag: \(r.mgr.needsYou()) \(r.why("trip"))")
    #expect(r.wait(5) { log.all.count >= 1 })
    // several more ticks, past the ready timeout: the same dialog is not announced again, and the start was not given up
    usleep(3_500_000)
    #expect(log.all.count == 1, "\(log.all)")
    let n = try #require(log.all.first)
    #expect(n.thread == "trip")
    #expect(n.text == "This thread's session is waiting on a 'trust this folder' prompt; open this thread in Terminals on the Mac to answer.")
    // it stays up for the owner to answer, and nothing was typed
    #expect(r.state("trip") == "starting", "\(r.why("trip"))")
    #expect(r.typedLines.isEmpty)
    #expect(r.allEvents.contains(.needsYou(thread: "trip", prompt: "trust this folder")))
  }

  /// The owner answers in the pane: the flag clears, the worker goes live, the pointer is typed, and no second notice goes out.
  /// Also the case where the bridge had already connected underneath the dialog (the ready file exists).
  @Test(arguments: [false, true]) func answeringItClearsTheFlagAndTheWorkerGoesLive(readyFirst: Bool) throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: readyFirst ? ["FAKE_REAL_START": "trust", "FAKE_REAL_READY_FIRST": "1"] : ["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] != nil })
    #expect(r.wait(5) { log.all.count == 1 })
    r.ownerPressesEnter("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.mgr.needsYou().isEmpty }, "the flag clears once the screen has changed")
    #expect(r.wait(5) { r.typedLines.count == 1 }, "the pointer is typed once the dialog is gone")
    usleep(600_000)
    #expect(log.all.count == 1)
  }

  /// A post that fails is tried again, then the owner is told it never went. It never reads as sent.
  @Test func aNoticeThatCannotBePostedIsRetriedThenReported() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    let log = NoticeLog()
    log.outcome = .failed
    r.trackNotices(log, retry: 0.1)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.allEvents.contains(.noticeFailed(thread: "trip")) }, "\(log.all.count) tries")
    #expect(log.all.count == 3)
    usleep(800_000)
    #expect(log.all.count == 3, "it gives up after three")
    #expect(r.mgr.needsYou()["trip"] != nil, "the flag stays: the dialog is still there")
  }

  /// Resume from the Terminals window: a parked worker starts again, with the same session.
  @Test func resumeFromTheWindowStartsAParkedWorkerAndKeepsAWakeAlreadyWaiting() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    r.makeManager(idle: 1.0)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.liveCount("trip") == 1 })
    let sid = try #require(r.entry("trip")?.session_id)
    #expect(r.wait(10) { r.state("trip") == "parked" })
    #expect(r.mgr.requestResume("../x") == .failed, "not a thread id")
    #expect(r.mgr.requestResume("trip") == .asked)
    #expect(r.wait(10) { r.starts.count == 2 }, "\(r.why("trip"))")
    #expect(r.starts.last?.contains("--resume \(sid)") == true)
    // a wake the hub wrote is never replaced by ours. The loop is stopped first (`detach` waits for a tick in flight): a running loop
    // takes any wake, one it cannot read too (`takeWakes`, right), so the file this reads back could be gone by then.
    r.mgr.detach()
    let wake = r.talosHome + "/workers/trip/wake"
    try "hub-wrote-this".write(toFile: wake, atomically: true, encoding: .utf8)
    #expect(r.mgr.requestResume("trip") == .parkPending, "a wake that can't be read is not a start")
    #expect(try String(contentsOfFile: wake, encoding: .utf8) == "hub-wrote-this")
  }

  // MARK: R1-12, R1-6, R1-8, R1-3, R1-5, preamble

  /// R1-6: a worker waiting on the owner is not parked for being quiet.
  @Test func aNeedsYouWorkerIsNotIdleParked() throws {
    let trigger = TestTemp.base + "dlg-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "empty", "FAKE_REAL_SWITCH": trigger, "FAKE_REAL_THEN": "trust-dialog"])
    defer {
      r.teardown()
      unlink(trigger)
    }
    // Idle is long until the wake's pointer is settled: the manager reads the pane again after the Enter (EnterDetection) and, when a
    // dialog has taken the screen by then, cannot tell the Enter went into the box, so it holds the pointer as owed, which rightly
    // holds the park too. On a loaded machine that check ran after the dialog came, and the control below never parked (hostile
    // run bf9ee62, 11-18). So: the pointer is typed and its check done, THEN the dialog, THEN the 2 s idle that this test is about.
    r.makeManager(idle: 600)
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(10) { r.typedLines.count == 1 }, "\(r.typedLines)")
    #expect(r.enterCheckDone("trip"), "the pointer's Enter check")
    FileManager.default.createFile(atPath: trigger, contents: nil)
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] != nil })
    r.mgr.tune { $0.idleSecondsOverride = 2.0 }
    // well past the idle time, and past the busy window: still up
    usleep(5_000_000)
    #expect(r.up("trip"), "parked while waiting on the owner: \(r.why("trip"))")
    #expect(r.starts.count == 1)
    // control: with the dialog answered, the same worker parks for being idle
    r.ownerPressesEnter("trip")
    #expect(r.wait(15) { r.state("trip") == "parked" }, "\(r.why("trip"))")
  }

  /// R1-3 in the running app's own loop: quoted dialog words never flag, whatever is on screen.
  @Test func quotedDialogWordsNeverFlag() throws {
    let r = try WorkerRig(scenario: "worker-quote.sh", extraEnv: ["FAKE_QUOTE_NO_MENU": "1"])
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    usleep(3_000_000)  // far past the settle time
    #expect(r.mgr.needsYou().isEmpty, "\(r.mgr.needsYou())")
    #expect(log.all.isEmpty)
    #expect(!r.allEvents.contains { if case .needsYou = $0 { return true } else { return false } })
  }

  /// R1-3: a login dialog flags a running worker too (control for the false-positive cases).
  @Test func aLoginDialogOnARunningWorkerFlags() throws {
    let trigger = TestTemp.base + "dlg-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(scenario: "worker-trust.sh", extraEnv: ["FAKE_TRUST_LATE": trigger, "FAKE_TRUST_LOGIN": "1"])  // SYNTHETIC login dialog: no real capture
    defer {
      r.teardown()
      unlink(trigger)
    }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") })
    #expect(r.waitWakePointerSettled("trip"), "\(r.typedLines) \(r.allEvents)")
    FileManager.default.createFile(atPath: trigger, contents: nil)
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "sign in" })
    #expect(r.wait(5) { log.all.count == 1 })
  }

  /// R1-8: a relaunch with the same dialog still open does not post again.
  @Test func aRelaunchDoesNotAnnounceTheSameOpenDialogAgain() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { log.all.count == 1 })
    usleep(900_000)  // a heartbeat with the pane pid in workers.json
    r.mgr.detach()
    let again = r.makeManager()
    r.trackNotices(log, dialogLimit: 900, on: again)
    again.tune { $0.noticeDebounce = 0.01 }  // not the debounce: the open dialog is what holds it
    r.firstTick(again)
    again.startTicking()
    #expect(r.wait(10) { again.needsYou()["trip"] != nil }, "re-adopted and flagged again: \(r.why("trip"))")
    usleep(1_500_000)
    #expect(log.all.count == 1, "re-announced after a relaunch")
  }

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
    usleep(2_000_000)
    #expect(r.typedLines.isEmpty, "typed onto a draft: \(r.typedLines)")
    #expect(r.tmuxCmd(["list-clients"]).out.isEmpty, "no client was attached")
    #expect(log.all.isEmpty, "a held draft says nothing in the thread (the hub's deadline is 10 minutes): \(log.all)")
    FileManager.default.createFile(atPath: clear, contents: nil)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the pointer goes once the box is clear")
    #expect(r.wait(5) { r.mgr.needsYou().isEmpty })
  }

  /// R2-1: the REAL trust dialog (no numbered options) is flagged on a start that never gets ready, and the start is not killed
  /// by the ready timeout while it waits for the owner.
  @Test func theRealTrustDialogIsNotKilledByTheReadyTimeout() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    r.mgr.tune { $0.readyTimeout = 1.5 }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "trust this folder" })
    usleep(4_000_000)  // far past the ready timeout
    #expect(r.state("trip") == "starting", "\(r.why("trip"))")
    #expect(r.entry("trip")?.error == nil)
    #expect(log.all.count == 1)
  }

}
