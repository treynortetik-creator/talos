import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Pane-prompts plan rows 8 and 9 on MAIN's pane: a tool permission and the agent's own question are a Mac popup (answered only by a real click, which
/// reaches `popupAnswerMain` only from the popup button's action) and an offer for the phone card (`supervisor.main_dialog`, answered only by the owner's
/// signed tap in `main-dialog-answer.json`). Real private tmux server; `pane-select.sh` draws the REAL captures and logs every key.
@Suite("Tool permission and question on Main", .enabled(if: Rig.hasTmux))
struct PaneSelectMainTests {
  private func make(_ pane: String, _ extra: [String: String] = [:], memory: Double? = nil, settle: Double = 0.6) throws -> (Rig, KeyLog) {
    let keys = KeyLog()
    var t = Rig.defaultTimings()
    t.promptSettle = settle
    if let memory { t.safetyUnsentMemory = memory }
    var env = ["FAKE_DLG_KEYLOG": keys.path, "FAKE_PANE": pane]
    env.merge(extra) { _, b in b }
    let r = try Rig(.tmux, scenario: "pane-select.sh", env: env, timings: t)
    return (r, keys)
  }

  private func offered(_ r: Rig) throws -> DialogOffer {
    r.start()
    #expect(r.wait(25) { r.sup.panePopupItem() != nil }, "audit: \(r.audit)")
    return try #require(r.sup.panePopupItem()).dialog
  }

  private func click(_ r: Rig, _ o: DialogOffer, _ choice: Int, label: String? = nil) -> PopupAnswerResult? {
    let box = ResultBox()
    r.sup.popupAnswerMain(dialogId: o.id, action: .choose(choice, label: label ?? o.options[choice])) { box.value = $0 }
    _ = r.wait(10) { box.value != nil }
    return box.value
  }

  /// What a failed expectation needs to say where it stopped: the keys the pane logged, what its screen shows now and the audit. The load flake
  /// (a click reported pressed while the pane logged no key, once in a run beside CI) could not be told apart from a slow pane without them.
  private func why(_ r: Rig, _ keys: KeyLog) -> String {
    "keys \(keys.keys); screen \((r.sup.host.visibleRows() ?? ["<unreadable>"]).filter { !$0.isEmpty }.prefix(6)); audit: \(r.audit)"
  }

  /// The owner's signed tap for Main's offer, as the bridge writes it (`main-dialog-answer.json` in the default thread's folder), free text signed in.
  @discardableResult
  private func tap(_ r: Rig, _ o: DialogOffer, owner: TestOwner, choice: Int, control: String, text: String? = nil) throws -> [String: Any] {
    try Self.tap(r, o, owner: owner, choice: choice, control: control, text: text)
  }

  @discardableResult
  static func tap(_ r: Rig, _ o: DialogOffer, owner: TestOwner, choice: Int, control: String, text: String? = nil) throws -> [String: Any] {
    let cardId = "c_01JBF3V7Q8K2M4N6P8R0S2T405"
    var payload: [String: Any] = ["dialog_id": o.id, "dialog_kind": o.kind.rawValue, "expires_at": o.expires_at, "options": o.options, "thread": "general"]
    payload["subject"] = o.subject.map { $0 as Any } ?? NSNull()
    if let f = o.free_text { payload["free_text"] = f }
    let binding = TestOwner.json(["id": cardId, "kind": "dialog", "thread_id": "general", "payload": payload, "title": "Allow this tool request?", "primary_label": "Answer"])
    var frame: [String: Any] = [
      "type": "card.resolve", "v": 1, "id": "01JBF3V7Q8K2M4N6P8R0S2T4AC", "card_id": cardId, "action": "primary", "device_id": owner.deviceId,
      "payload_hash": "sha256:" + TestOwner.hex(binding), "ts": ISOTime.string(Date().timeIntervalSince1970), "choice": choice,
    ]
    if let text { frame["text"] = text }
    let signed = TestOwner.json(frame)
    let file: [String: Any] = [
      "v": 2, "dialog_id": o.id, "choice": choice, "label": o.options[choice], "by": "Test phone", "at": ISOTime.string(Date().timeIntervalSince1970),
      "control_id": control, "proof": ["signed": signed, "osig": owner.osig(signed), "device_id": owner.deviceId, "binding": binding],
    ]
    try FileManager.default.createDirectory(atPath: r.generalDir, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: file).write(to: URL(fileURLWithPath: r.answerPath), options: .atomic)
    return file
  }

  @Test(arguments: [(0, "DIGIT:1"), (1, "DIGIT:4")])
  func aClickOnAllowOnceOrDenyIsOneNumberKeyAndTheOfferIsOnce(choice: Int, key: String) throws {
    let (r, keys) = try make("tool")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    #expect(click(r, o, choice, label: "Allow all of them") == .nothing(.screenChanged), "a click that names another label presses nothing")
    #expect(keys.keys.isEmpty)
    #expect(click(r, o, choice) == .pressed(choice: choice, label: o.options[choice]), "audit: \(r.audit)")
    #expect(r.wait(5) { keys.keys == [key] }, "the pane logged no \(key): \(why(r, keys))")
    #expect(click(r, o, choice) == .nothing(.notOffered) || click(r, o, 1 - choice) == .nothing(.notOffered))
    #expect(keys.keys == [key], "a second click pressed again: \(why(r, keys))")
    #expect(r.audit.contains("main_pane_answered"))
    #expect(r.wait(10) { r.sup.panePopupItem() == nil }, "the offer stayed after its answer: \(why(r, keys))")
  }

  @Test func aSignedTapOnAToolPermissionPressesOnceAndAForgedOneNothing() throws {
    let (r, keys) = try make("tool")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    let owner = TestOwner()
    try r.pairPhone(owner)
    // an answer from a device that is not paired
    try tap(r, o, owner: TestOwner(), choice: 0, control: "ctl_1")
    #expect(r.wait(20) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "unverified", "\(String(describing: r.result))")
    #expect(keys.keys.isEmpty)
    try tap(r, o, owner: owner, choice: 0, control: "ctl_2")
    #expect(r.wait(20) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "pressed", "\(String(describing: r.result))")
    #expect(r.wait(5) { keys.keys == ["DIGIT:1"] }, "\(keys.keys)")
  }

  @Test func aScreenChangeBetweenTheOfferAndTheClickPressesNothing() throws {
    let swap = TestTemp.base + "talos-pane-swap-\(UUID().uuidString.prefix(8))"
    defer { unlink(swap) }
    let (r, keys) = try make("tool", ["FAKE_PANE_SWAP": swap])
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    FileManager.default.createFile(atPath: swap, contents: Data())
    let tmux = { ProcessRunner.run([Rig.tmuxPath!, "-L", r.socket, "capture-pane", "-p", "-J", "-t", "=agent:"], env: ["PATH": "/usr/bin:/bin"]).out }
    #expect(r.wait(10) { tmux().contains("rm -rf build") }, "the other prompt is drawn")
    #expect(click(r, o, 0) == .nothing(.screenChanged) || click(r, o, 0) == .nothing(.notOffered), "the old offer presses nothing")
    #expect(keys.keys.isEmpty, "\(keys.keys)")
    #expect(r.wait(15) { r.sup.panePopupItem().map { $0.dialog.id != o.id } == true }, "the new prompt is its own offer")
    #expect(r.sup.panePopupItem()?.dialog.subject == "Bash command \u{00B7} rm -rf build && ls -l")
  }
}
