import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Issue 1890: a thread session's ask that its own PermissionRequest hook put on a card never also gets "Talos could not put it on a card". The
/// screens are the real captures, drawn by the fake `claude` on a private tmux server; `trackNotices` leaves no wait for a pane card, so without
/// the hook's file the line comes at once (WorkerPromptRelayTests).
@Suite("A hook's card holds the thread's line", .serialized, .enabled(if: Rig.hasTmux))
struct HookCardNoticeTests {
  private func rig(_ screen: String) throws -> (WorkerRig, NoticeLog) {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "screen:" + screen])
    let log = NoticeLog()
    r.trackNotices(log)
    return (r, log)
  }

  /// The bridge's file, as of now: this test process stands in for the bridge that is alive.
  private func hold(_ r: WorkerRig, _ kind: String, for seconds: Double) throws {
    let dir = r.talosHome + "/workers/trip"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let holds = [["kind": kind, "until": ISOTime.string(Date().timeIntervalSince1970 + seconds)]]
    let body: [String: Any] = ["v": 1, "thread_id": "trip", "pid": Int(getpid()), "holds": holds]
    try JSONSerialization.data(withJSONObject: body).write(to: URL(fileURLWithPath: dir + "/" + HookCard.fileName), options: .atomic)
  }

  @Test(arguments: [("bash-permission", "bash", "Bash command"), ("askuser-select", "question", "question")])
  func noLineWhileTheCardIsOpenAndOneOnceItEndedWithThePromptStillThere(screen: String, kind: String, name: String) throws {
    let (r, log) = try rig(screen)
    defer { r.teardown() }
    try hold(r, kind, for: 3600)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.needsYou()["trip"] == name }, "still flagged: \(r.why("trip"))")
    // timing-ok: a negative window: well past the settle time, the card is open and nothing is said
    usleep(2_500_000)
    #expect(log.all.isEmpty, "\(log.all)")
    try hold(r, kind, for: -1)
    #expect(r.wait(10) { log.all.count == 1 }, "\(r.why("trip"))")
    #expect(log.all.first?.thread == "trip" && log.all.first?.text.contains("could not put it on a card") == true, "\(log.all)")
  }

  /// A hook's card says nothing about a dialog that is not an ask of the agent's.
  @Test func aTrustDialogStillGetsItsLine() throws {
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: ["FAKE_REAL_START": "trust"])
    let log = NoticeLog()
    r.trackNotices(log)
    defer { r.teardown() }
    try hold(r, "other", for: 3600)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { log.all.count == 1 }, "\(r.why("trip"))")
  }
}
