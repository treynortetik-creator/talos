import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

extension WorkerRig {
  /// The kinds `notice.json` holds open for a worker.
  func openNoticeKinds(_ id: String) -> Set<String> {
    struct Record: Decodable { var open: Bool }
    let d = FileManager.default.contents(atPath: talosHome + "/workers/\(id)/notice.json") ?? Data()
    let m = (try? JSONDecoder().decode([String: Record].self, from: d)) ?? [:]
    return Set(m.filter { $0.value.open }.keys)
  }

  /// The notice kind of the prompt on a worker's pane now (`prompt: <hash>`), as the manager reads the screen.
  func promptKindOnPane(_ id: String) -> String? {
    let rows = TmuxCommands.parseCapture(tmuxCmd(["capture-pane", "-p", "-J", "-t", "=t-\(id):"]).out)
    return PromptDetector.detect(rows).map { "prompt: \($0.hash)" }
  }

  /// Waits until the pointer's Enter on `id` has gone AND its Enter check has taken every read (`scheduleEnterCheck`: one right after
  /// the Enter, one `EnterDetection.laterDelay` on and, when that one still shows the line, one more at `EnterDetection.slowDelay`).
  /// A prompt drawn before the last of those reads is one the Enter may have answered, and the app rightly says so; a test about a
  /// prompt that comes later must draw it after. The fake `claude` logging the line only says the key arrived, not that the check is done.
  /// The check's reads are timers on the manager's own serial queue, so two hops queued there, each due after any read the one before
  /// it could have been waiting on (and so behind it), run only once every read has run. No product state is touched.
  /// A test that draws a dialog on a LIVE worker waits for this first: the wake's pointer (one typed line and its Enter) and the Enter's
  /// reads are done, or the dialog may come up right after that Enter and be flagged "enter may have answered", which the app rightly
  /// does (2026-11-22: aDialogThatHasNotHeldStillIsNotFlaggedYet failed 1 in 100 with exactly that flag).
  /// One look at the same condition, for a caller that polls (the manager is stepped by the test).
  func waitWakePointerSettledNoWait(_ id: String) -> Bool { typedLines.count == 1 }

  func waitWakePointerSettled(_ id: String) -> Bool {
    wait(10) { typedLines.count == 1 } && enterCheckDone(id)
  }

  func enterCheckDone(_ id: String, timeout: Double = 10) -> Bool {
    guard wait(timeout, { allEvents.contains(.pointer(thread: id)) }) else { return false }  // the tick that sent the Enter has run
    let q = mgr.queue
    let done = DispatchSemaphore(value: 0)
    q.async {  // behind the tick that sent the Enter and scheduled the check
      q.asyncAfter(deadline: .now() + EnterDetection.slowDelay) {  // behind the read due laterDelay after the Enter
        q.asyncAfter(deadline: .now() + EnterDetection.slowDelay) { done.signal() }  // behind a slow read that read scheduled
      }
    }
    return done.wait(timeout: .now() + timeout) == .success
  }
}

/// Terminal prompts nobody named reach the owner ("terminal prompts must relay to Talos"): a tool permission, the agent's own
/// question, any Select. Main's notice goes to the default thread, a worker's to its own thread. The screens are REAL Claude Code
/// 2.1.318 captures (Fixtures/real-2.1.318) printed back by the fake `claude`; private `-L talos-test-*` tmux sockets, fake HOME.
@Suite("Worker prompts reach its own thread", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerPromptRelayTests {
  static let named = """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"OC Test","kind":"fixed","session":"dedicated"}]}
    """
  static let bashLine = "This thread is waiting for your answer to a question from Claude. Talos could not put it on a card, so nothing was pressed and it still waits for your answer."

  private func rig(_ extra: [String: String]) throws -> (WorkerRig, NoticeLog) {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: extra)
    let log = NoticeLog()
    r.trackNotices(log)
    try Self.named.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    return (r, log)
  }

  /// A permission prompt comes up on a live worker: flagged, one line into ITS thread (not the default one), nothing typed.
  @Test func aToolPermissionPromptOnALiveWorkerNotifiesItsOwnThreadOnce() throws {
    let trigger = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))"
    let (r, log) = try rig(["FAKE_REAL_START": "empty", "FAKE_REAL_SWITCH": trigger, "FAKE_REAL_THEN": "bash-permission"])
    defer {
      r.teardown()
      unlink(trigger)
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.typedLines.count == 1 })
    // the wake's pointer is entered and its Enter check done before the prompt comes: a prompt drawn while the check still reads the
    // pane is one that Enter may have answered, a notice of its own kind that this test is not about (it lost that race under load)
    #expect(r.enterCheckDone("trip"), "\(r.allEvents)")
    #expect(log.all.isEmpty, "a notice before the prompt: \(log.all)")
    FileManager.default.createFile(atPath: trigger, contents: nil)
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "Bash command" }, "\(r.mgr.needsYou())")
    #expect(r.wait(5) { log.all.count == 1 })
    usleep(1_500_000)  // timing-ok: well past the settle time and the debounce of a flap
    #expect(log.all.count == 1, "\(log.all)")
    #expect(log.all.first?.thread == "trip")
    #expect(log.all.first?.text == Self.bashLine)
    #expect(r.allEvents.contains(.needsYou(thread: "trip", prompt: "Bash command")))
    #expect(r.typedLines.count == 1, "nothing was typed into the prompt")
    #expect(r.up("trip"), "a live worker stays live")
  }

  /// A worker that opens on a Select (the agent's own question here) stays up for the owner, is flagged, and the pointer is NOT
  /// typed into it (it would answer the Select).
  @Test func aPromptOnAStartingWorkerHoldsTheStartAndTheTypedPointer() throws {
    let (r, log) = try rig(["FAKE_REAL_START": "screen:askuser-select", "FAKE_REAL_NOT_READY": "1"])
    defer { r.teardown() }
    // The ready timeout runs from the start until the tick first sees the prompt (a seen prompt restarts it). Two real seconds was
    // shorter than a loaded Mac's first look at the pane, so the start failed before the Select was seen (Q-PRL): stretch it by the
    // wait scale, and the hold-still sleep below with it, so it is still "past the ready timeout".
    let readyTimeout = 2 * waitScale
    r.mgr.tune { $0.readyTimeout = readyTimeout }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "question" }, "\(r.mgr.needsYou()) \(r.why("trip"))")
    #expect(r.wait(5) { log.all.count == 1 })
    usleep(UInt32((readyTimeout + 0.8) * 1_000_000))  // past the ready timeout
    #expect(r.state("trip") == "starting", "\(r.why("trip"))")
    #expect(log.all.count == 1)
    #expect(log.all.first?.text == "This thread is waiting for your answer to a question from Claude. Talos could not put it on a card, so nothing was pressed and it still waits for your answer.")
    #expect(r.typedLines.isEmpty, "\(r.typedLines)")
  }

  /// The pointer waits behind a prompt that appeared while a message was pending, and is typed once the prompt is gone.
  @Test func theAnsweredPromptClearsTheFlagAndTheWorkerTakesItsPointer() throws {
    let go = TestTemp.base + "prm-\(UUID().uuidString.prefix(6))"
    let (r, log) = try rig(["FAKE_REAL_START": "screen:bash-permission", "FAKE_REAL_SWITCH": go, "FAKE_REAL_THEN": "empty-input"])
    defer {
      r.teardown()
      unlink(go)
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "Bash command" }, "\(r.why("trip"))")
    #expect(r.wait(5) { log.all.count == 1 })
    #expect(r.typedLines.isEmpty)
    FileManager.default.createFile(atPath: go, contents: nil)  // the owner answered in the pane
    #expect(r.wait(10) { r.mgr.needsYou().isEmpty }, "\(r.mgr.needsYou())")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.typedLines.count == 1 }, "the pointer goes in once the prompt is gone")
    #expect(log.all.count == 1)
  }

  /// A relaunch of the app with the prompt still open keeps the one notice.
  @Test func aRelaunchKeepsOneNoticeForAnOpenPrompt() throws {
    let (r, log) = try rig(["FAKE_REAL_START": "screen:bash-permission"])
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { log.all.count == 1 }, "\(r.why("trip"))")
    let kind = try #require(r.promptKindOnPane("trip"))
    // its record is open and a heartbeat has put the pane pid in workers.json
    #expect(r.wait(5) { r.openNoticeKinds("trip").contains(kind) && (r.fileOnDisk?.threads["trip"]?.pane_pid ?? 0) > 1 }, "\(r.openNoticeKinds("trip"))")
    r.mgr.detach()
    let again = r.makeManager()
    r.trackNotices(log, dialogLimit: 900, on: again)
    again.tune { $0.promptDebounce = 0.01 }  // not the debounce: the open prompt is what holds it
    r.firstTick(again)
    again.startTicking()
    #expect(r.wait(10) { again.needsYou()["trip"] == "Bash command" }, "re-adopted and flagged again: \(r.why("trip"))")
    usleep(1_200_000)  // timing-ok: a negative window, nothing may come in it
    #expect(log.all.count == 1, "re-announced after a relaunch: \(log.all)")
  }

  /// A known dialog is announced as itself, once, and never also as a generic prompt.
  @Test func aKnownDialogHasNoGenericDouble() throws {
    let (r, log) = try rig(["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "trust this folder" })
    #expect(r.wait(5) { log.all.count == 1 })
    usleep(1_200_000)  // timing-ok: a negative window, nothing may come in it
    #expect(log.all.count == 1, "\(log.all)")
    #expect(log.all.first?.text == "This thread is waiting for you: should it trust this folder? Answer on your Mac: \(MacWords.agentScreenPath), then pick this thread.")
    #expect(r.allEvents.filter { if case .needsYou = $0 { return true } else { return false } }.count == 1)
  }
}

@Suite("Main's prompts reach the default thread", .serialized, .enabled(if: Rig.hasTmux))
struct MainPromptRelayTests {
  private static func timings() -> Supervisor.Timings {
    var t = Supervisor.Timings()
    t.tick = 0.2
    t.agentsPoll = 0.5
    t.backoff = Backoff(steps: [0.3, 0.5, 0.5, 0.5, 0.5], jitter: 0)
    t.dialogStall = 600  // the older "unknown question" warning must not be what these tests watch
    t.promptSettle = 1.0  // the settle is real time against the 0.2 s tick: leave room for a loaded Mac
    t.stopGrace = 3
    return t
  }

  private func running(_ screen: String) throws -> Rig {
    let r = try Rig(.tmux, scenario: "prompt-real.sh", env: ["FAKE_PROMPT_SCREEN": screen], timings: Self.timings())
    try coldStartConfirmed(r)
    return r
  }

  /// A prompt the Mac cannot read whole (here the first-run theme Select: no card for it) gets the line, once, on the default thread.
  @Test func aPromptTheMacCannotCardPostsOnceToTheDefaultThread() throws {
    let r = try running("onboarding-theme")
    defer { r.teardown() }
    r.humanEnter()  // the fake session now shows the prompt
    #expect(r.wait(15) { r.sup.tickNow(); return r.phonePosts.count == 1 }, "posts \(r.phonePosts) audit \(r.audit)")
    #expect(r.phonePosts.first == "post general Testagent is waiting on a prompt; Talos could not put it on a card, so nothing was pressed and it still waits for your answer.")
    for _ in 0..<8 {
      usleep(150_000)
      r.sup.tickNow()
    }
    #expect(r.phonePosts.count == 1, "\(r.phonePosts)")
    // the owner answers it: the notice is over, and the next prompt would be a new one
    r.humanEnter()
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains("prompt_cleared") }, "audit \(r.audit)")
    #expect(r.phonePosts.count == 1)
  }

  /// A tool permission or the agent's question the Mac reads whole is a popup and a card (SupervisorPanePrompt.swift): the card is its notice, so no line.
  @Test(arguments: [("bash-permission", "tool_permission"), ("askuser-select", "agent_question")])
  func aToolPermissionOrQuestionInMainIsAPopupAndNoLine(screen: String, kind: String) throws {
    let r = try running(screen)
    defer { r.teardown() }
    r.humanEnter()
    #expect(r.wait(15) { r.sup.tickNow(); return r.sup.panePopupItem() != nil }, "audit \(r.audit)")
    #expect(r.sup.panePopupItem()?.dialog.kind.rawValue == kind)
    for _ in 0..<6 {
      usleep(150_000)
      r.sup.tickNow()
    }
    #expect(r.phonePosts.isEmpty, "\(r.phonePosts)")
    #expect(r.audit.contains("prompt_notified"), "the prompt is still seen: audit \(r.audit)")
  }

  /// The app relaunched with the prompt still open: one notice, not two.
  @Test func aRelaunchKeepsOneNoticeForAnOpenPrompt() throws {
    let r = try running("onboarding-theme")
    defer { r.teardown() }
    r.humanEnter()
    #expect(r.wait(15) { r.sup.tickNow(); return r.phonePosts.count == 1 }, "posts \(r.phonePosts) audit \(r.audit)")
    let pid = try #require(r.sup.status.childPid)
    r.sup.detach()
    let s2 = r.makeSupervisor()
    s2.startTicking()
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(5) { s2.status.childPid == pid })
    for _ in 0..<10 {
      usleep(150_000)
      s2.tickNow()
    }
    #expect(r.phonePosts.count == 1, "\(r.phonePosts)")
    #expect(r.audit.contains("prompt_already_open"), "audit \(r.audit)")
  }

  /// The sign-in exemption is for the sign-in screen itself: a real permission prompt (a subagent's `rm` run, which has no card, so the
  /// generic line is its only notice) with a transcript row that reads "Select login method:" above it is still announced.
  /// SYNTHETIC: Fixtures/synthetic/perm-subagent-rm-quotes-login.txt is the real 2.1.322 capture with that one row added.
  @Test func aPermissionPromptThatQuotesTheLoginMethodRowStillPostsTheGenericLine() throws {
    let r = try running("../synthetic/perm-subagent-rm-quotes-login")
    defer { r.teardown() }
    r.humanEnter()
    #expect(r.wait(15) { r.sup.tickNow(); return r.phonePosts.count == 1 }, "posts \(r.phonePosts) audit \(r.audit)")
    #expect(r.phonePosts.first?.contains("Talos could not put it on a card") == true, "\(r.phonePosts)")
    #expect(!r.audit.contains("main_signed_out_told"), "audit \(r.audit)")
  }
}
