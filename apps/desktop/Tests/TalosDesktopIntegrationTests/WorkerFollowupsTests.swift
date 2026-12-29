import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@Suite("Mac twins of the Linux supervisor fixes", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerFollowupsTests {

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
  }
}
