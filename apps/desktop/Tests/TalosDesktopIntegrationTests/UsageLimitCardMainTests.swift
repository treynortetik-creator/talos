import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Pane-prompts plan row 7 on MAIN's pane: the usage-limit menu is a Mac popup (a real click) and an offer for the phone card (`supervisor.main_dialog`,
/// answered only by the owner's signed tap in `main-dialog-answer.json`). Stop and wait is one Escape; Switch model is Escape, `/model`, Enter. Real
/// private tmux server; `main-usage-limit.sh` draws the SYNTHETIC screen (no real capture exists yet) and logs every key.
@Suite("Usage-limit card on Main", .serialized, .enabled(if: Rig.hasTmux))
struct UsageLimitCardMainTests {
  private func make(_ extra: [String: String] = [:]) throws -> (Rig, KeyLog) {
    let keys = KeyLog()
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    var env = ["FAKE_DLG_KEYLOG": keys.path, "FAKE_UL_ESC_ENDS": "1"]
    env.merge(extra) { _, b in b }
    let r = try Rig(.tmux, scenario: "main-usage-limit.sh", env: env, timings: t)
    return (r, keys)
  }

  private func offered(_ r: Rig) throws -> DialogOffer {
    r.start()
    #expect(r.wait(20) { isRunning(r.phase()) }, "\(r.phase()) audit: \(r.audit)")
    FileManager.default.createFile(atPath: r.stateDir + "/ul", contents: nil)
    #expect(r.wait(25) { r.sup.panePopupItem() != nil }, "audit: \(r.audit)")
    return try #require(r.sup.panePopupItem()).dialog
  }

  @discardableResult
  private func tap(_ r: Rig, _ o: DialogOffer, owner: TestOwner, choice: Int, control: String) throws -> [String: Any] {
    let cardId = "c_01JBF3V7Q8K2M4N6P8R0S2T406"
    var payload: [String: Any] = ["dialog_id": o.id, "dialog_kind": o.kind.rawValue, "expires_at": o.expires_at, "options": o.options, "thread": "general"]
    payload["subject"] = o.subject.map { $0 as Any } ?? NSNull()
    let binding = TestOwner.json(["id": cardId, "kind": "dialog", "thread_id": "general", "payload": payload, "title": "x", "primary_label": "Answer"])
    let frame: [String: Any] = [
      "type": "card.resolve", "v": 1, "id": "01JBF3V7Q8K2M4N6P8R0S2T4AD", "card_id": cardId, "action": "primary", "device_id": owner.deviceId,
      "payload_hash": "sha256:" + TestOwner.hex(binding), "ts": ISOTime.string(Date().timeIntervalSince1970), "choice": choice,
    ]
    let signed = TestOwner.json(frame)
    let file: [String: Any] = [
      "v": 2, "dialog_id": o.id, "choice": choice, "label": o.options[choice], "by": "Test phone", "at": ISOTime.string(Date().timeIntervalSince1970),
      "control_id": control, "proof": ["signed": signed, "osig": owner.osig(signed), "device_id": owner.deviceId, "binding": binding],
    ]
    try FileManager.default.createDirectory(atPath: r.generalDir, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: file).write(to: URL(fileURLWithPath: r.answerPath), options: .atomic)
    return file
  }

  @Test func aSignedTapPressesOnceAndAForgedOneNothing() throws {
    let (r, keys) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    let owner = TestOwner()
    try r.pairPhone(owner)
    try tap(r, o, owner: TestOwner(), choice: 0, control: "ctl_1")
    #expect(r.wait(20) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "unverified", "\(String(describing: r.result))")
    #expect(keys.keys.isEmpty)
    try tap(r, o, owner: owner, choice: 0, control: "ctl_2")
    #expect(r.wait(20) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "pressed", "\(String(describing: r.result))")
    #expect(r.wait(5) { keys.keys == ["ESC"] }, "\(keys.keys)")
  }
}
