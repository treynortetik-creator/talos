import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Pane-prompts plan row 7 on a thread session's pane (the Mac): Claude Code's usage-limit menu (SYNTHETIC `usage-limit.txt`, drawn by `dialog-real.sh`
/// with FAKE_DLG=ul; no real capture exists yet) is offered as a card that says when the limit resets and has two buttons. A signed tap on Stop and wait
/// presses ONE Escape; Switch model presses Escape, types `/model` and presses Enter; nothing else is ever pressed on it. Real private tmux server; the
/// fake logs every key it receives (FAKE_DLG_UL_ESC_ENDS=1 makes a lone Escape do what the menu's own `Esc to cancel` does).
@Suite("Usage-limit card on a thread", .serialized, .enabled(if: Rig.hasTmux))
struct UsageLimitCardThreadTests {
  private func make(_ extra: [String: String] = [:], ackWait: Double = 600) throws -> (WorkerRig, KeyLog, NoticeLog, TestOwner) {
    let keys = KeyLog()
    var env = ["FAKE_DLG": "ul", "FAKE_DLG_KEYLOG": keys.path, "FAKE_DLG_UL_ESC_ENDS": "1"]
    env.merge(extra) { _, b in b }
    let r = try WorkerRig(scenario: "dialog-real.sh", extraEnv: env)
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.cardAckWait = ackWait }
    let o = TestOwner()
    try r.writeDevices([o.entry()])
    return (r, keys, log, o)
  }

  private func offered(_ r: WorkerRig) throws -> DialogOffer {
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { r.offer != nil }, "no offer: \(r.why("trip")) \(r.mgr.needsYou())")
    return try #require(r.offer)
  }

  @Test func aSlashListWithItsCursorOnMemoryGetsNoEnterAndTheTypedWordsAreCleared() throws {
    let (r, keys, _, owner) = try make(["FAKE_DLG_UL_LIST": "memory"])
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")
    #expect(r.wait(40) { r.resultControl() == "ctl_1" })
    let res = try #require(r.result)
    #expect(res["outcome"] as? String == "partial" && res["reason"] as? String == "cleared" && res["label"] as? String == "Switch model", "\(res)")
    #expect(r.wait(10) { keys.answers.filter { $0 == "BSPACE" }.count == 6 }, "\(keys.keys)")
    #expect(keys.answers == ["ESC"] + "/model".map { "CHAR:\($0)" } + Array(repeating: "BSPACE", count: 6), "no Enter: \(keys.keys)")
  }
}
