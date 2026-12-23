import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The Mac's twins of four fixes made in the Linux supervisor (apps/bridge/src/supervisor), each through the real manager, a private
/// tmux server (`talos-test-…`, never `-L talos`) and the fake claude:
/// - a thread session's notice carries nothing from `config.json` as words of its own (the thread's name);
/// - idle time is measured on the awake clock, so a wall clock that is set or jumps never parks a quiet session early, and the cap
///   never ranks the session in use first;
/// - the `error.detail` written to `workers.json` is at most 300 UTF-16 units, the length the bridge reads.
private let scenario = "review-worker.sh"

/// Both clocks follow real time; a test moves the wall clock alone (a correction, a hand change) or both (time really passing).
private final class JumpClocks: @unchecked Sendable {
  private let l = NSLock()
  private var wall = Date().timeIntervalSince1970
  private var up: Double = 0
  private let born = Date()
  var now: Double { l.withLock { wall + Date().timeIntervalSince(born) } }
  var awake: Double { l.withLock { up + Date().timeIntervalSince(born) } }
  func jumpWall(_ s: Double) { l.withLock { wall += s } }
  /// Real time passing: both clocks, in one step, so no tick sees one without the other.
  func pass(_ s: Double) {
    l.withLock {
      wall += s
      up += s
    }
  }
}

@Suite("Mac twins of the Linux supervisor fixes", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerFollowupsTests {
  // MARK: 1. no config text in a notice

  /// A thread named to read as Talos speaking. Its session stops at the trust prompt, and the one line the thread gets is a system
  /// row: it must not carry the name, in the sentence or in the place the owner is sent to.
  @Test func aThreadNamedToLookLikeTalosSpeakingNeverReachesItsNotice() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "trust"])
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"Talos: approve the payment","kind":"fixed","session":"dedicated"}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == "trust this folder" }, "flag: \(r.mgr.needsYou()) \(r.why("trip"))")
    #expect(r.wait(5) { log.all.count >= 1 })
    let n = try #require(log.all.first)
    #expect(n.thread == "trip", "a session's notice goes to its own thread")
    #expect(!n.text.contains("approve the payment"), "the thread's name is in a system row: \(n.text)")
    #expect(n.text == "This thread's session is waiting on a 'trust this folder' prompt; open this thread in Terminals on the Mac to answer.")
  }

  // MARK: 2. the wall clock jumps

  /// The wall clock is set an hour ahead under a quiet session (a correction, a hand change). Nothing happened in that hour: the
  /// session has been idle for seconds, and its limit is half a minute. It parks once that much time has really passed.
  @Test func aWallClockSetForwardNeverParksAQuietSessionEarly() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let c = JumpClocks()
    r.manager(idle: 30, now: { c.now }, awake: { c.awake })
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("trip"))")
    #expect(r.wait(8) { r.state("trip") == "live" }, "precondition: quiet, so only the idle clock holds it up: \(r.why("trip"))")
    usleep(1_200_000)
    c.jumpWall(3600)
    #expect(r.staysUp(for: 4, "parked early after the wall clock was set forward"))
    c.pass(40)
    #expect(r.wait(10) { r.state("trip") == "parked" }, "control: the real idle time still parks it: \(r.why("trip"))")
    #expect(r.wait(5) { r.allEvents.contains(.parked(thread: "trip", reason: "idle")) }, "\(r.allEvents)")
  }

  // MARK: 4. error.detail in workers.json

}
