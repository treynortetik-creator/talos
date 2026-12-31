import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

extension WorkerRig {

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
    usleep(1_500_000)  // timing-ok: past prompt settle and debounce
    #expect(log.all.count == 1, "\(log.all)")
    #expect(log.all.first?.thread == "trip")
    #expect(r.allEvents.contains(.needsYou(thread: "trip", prompt: "Bash command")))
    #expect(r.typedLines.count == 1, "nothing was typed into the prompt")
    #expect(r.up("trip"), "a live worker stays live")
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
    #expect(r.phonePosts.first?.hasPrefix("post general ") == true)
    for _ in 0..<8 {
      r.clock.advance(0.15)
      r.sup.tickNow()
    }
    #expect(r.backgroundWork.wait(timeout: .now() + 10 * waitScale) == .success)
    #expect(r.phonePosts.count == 1, "\(r.phonePosts)")
    // the owner answers it: the notice is over, and the next prompt would be a new one
    r.humanEnter()
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains("prompt_cleared") }, "audit \(r.audit)")
    #expect(r.backgroundWork.wait(timeout: .now() + 10 * waitScale) == .success)
    #expect(r.phonePosts.count == 1)
  }
}
