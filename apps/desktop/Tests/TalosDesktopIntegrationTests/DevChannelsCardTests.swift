import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// Main's development-channels warning as a Needs-you card (the Mac side): every refusal of the guard is offered (`status.devDialog`, which
/// the worker manager writes to workers.json as `supervisor.main_dialog` and the bridge turns into a card); a guard that accepts offers nothing; the owner's
/// signed tap presses the key after a fresh look at the screen and, on "I am using this for local development", stores the launch he confirmed;
/// "Exit" presses Exit and stores nothing; a stale, replayed, forged or screen-changed answer presses nothing. Real pty, real private tmux server.
private let general = "general"

extension Rig {
  var generalDir: String { talosHome + "/workers/" + general }
  var devicesPath: String { talosHome + "/devices.json" }
  var answerPath: String { generalDir + "/main-dialog-answer.json" }
  var resultPath: String { generalDir + "/dialog-result.json" }
  var offer: DialogOffer? { sup.status.devDialog }
  var answeredEvents: [Int] {
    allEvents.compactMap { if case .devCardAnswered(_, let c) = $0 { return c } else { return nil } }
  }
  var result: [String: Any]? {
    FileManager.default.contents(atPath: resultPath).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
  }

  func pairPhone(_ owner: TestOwner) throws {
    try JSONSerialization.data(withJSONObject: ["version": 1, "devices": [owner.entry()]]).write(to: URL(fileURLWithPath: devicesPath), options: .atomic)
  }

  /// A tap on the card, as the bridge writes it: the owner's signature over the card.resolve frame, the card's binding, the answer file.
  @discardableResult
  func tap(
    _ offer: DialogOffer, owner: TestOwner, choice: Int, control: String, tsOffset: Double = 0, dialogId: String? = nil, thread: String = general,
    omitLaunchChanged: Bool = false, at: Double = Date().timeIntervalSince1970
  ) throws -> [String: Any] {
    let cardId = "c_01JBF3V7Q8K2M4N6P8R0S2T404"
    var payload: [String: Any] = [
      "dialog_id": offer.id, "dialog_kind": offer.kind.rawValue, "expires_at": offer.expires_at, "options": offer.options, "thread": thread,
    ]
    payload["subject"] = offer.subject.map { $0 as Any } ?? NSNull()
    if let lc = offer.launch_changed, !omitLaunchChanged { payload["launch_changed"] = lc }
    let binding = TestOwner.json([
      "id": cardId, "kind": "dialog", "thread_id": thread, "payload": payload, "title": "Allow Talos's development channel?", "primary_label": "Answer",
    ])
    let frame: [String: Any] = [
      "type": "card.resolve", "v": 1, "id": "01JBF3V7Q8K2M4N6P8R0S2T4AB", "card_id": cardId, "action": "primary", "device_id": owner.deviceId,
      "payload_hash": "sha256:" + TestOwner.hex(binding), "ts": ISOTime.string(Date().timeIntervalSince1970 + tsOffset), "choice": choice,
    ]
    let signed = TestOwner.json(frame)
    let o: [String: Any] = [
      "v": 2, "dialog_id": dialogId ?? offer.id, "choice": choice, "label": offer.options[choice], "by": "Test phone", "at": ISOTime.string(at),
      "control_id": control, "proof": ["signed": signed, "osig": owner.osig(signed), "device_id": owner.deviceId, "binding": binding],
    ]
    try FileManager.default.createDirectory(atPath: generalDir, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: answerPath), options: .atomic)
    return o
  }

  /// An answer file written as given (a copy of an earlier tap).
  func writeAnswerRaw(_ o: [String: Any]) throws {
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: answerPath), options: .atomic)
  }

  /// Waits for a card offer, with the supervisor ticking.
  func waitForOffer(_ cap: Double = 30) -> DialogOffer? {
    poll(cap) { sup.tickNow(); return offer }
  }
}

private func keyedEnv(_ keys: KeyLog, row: Int = 1) -> [String: String] { ["FAKE_DLG_KEYLOG": keys.path, "FAKE_START_ROW": "\(row)"] }

@Suite("Main's dev-channels dialog as a card", .serialized)
struct DevChannelsCardTests {
  // MARK: the tap

  /// "I am using this for local development" from the phone: one Enter after a fresh look, and this start goes on. It seals nothing: the
  /// answer file is checked against devices.json, which a program running as the owner can write too, so it is no stronger than an Enter in
  /// the pane. The next start of the same launch asks again; only a click at the Mac remembers it.
  @Test(.enabled(if: Rig.hasTmux))
  func theTapOnConfirmPressesEnterButSealsNothing() throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", env: keyedEnv(keys), launchConfirmed: false)
    defer { r.teardown() }
    let owner = TestOwner()
    try r.pairPhone(owner)
    r.start()
    let o = try #require(r.waitForOffer(), "audit: \(r.audit)")
    #expect(r.config.confirmedLaunch == nil)
    try r.tap(o, owner: owner, choice: 0, control: "ctl_1")
    #expect(r.wait(30) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" }, "no result: \(keys.keys), audit: \(r.audit)")
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["choice"] as? Int == 0 && r.result?["source"] as? String == "card", "\(String(describing: r.result))")
    #expect(r.result?["label"] as? String == "I am using this for local development")
    #expect(r.wait(30) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    #expect(keys.presses == ["ENTER"], "\(keys.keys)")
    #expect(r.config.confirmedLaunch == nil && r.config.confirmedLaunchMac == nil, "a file answer seals nothing")
    #expect(!r.trust.hasKey, "the seal key was never made or used")
    #expect(r.autoConfirms == 0, "the app pressed nothing by itself: \(r.audit)")
    #expect(r.answeredEvents == [0])
    #expect(r.wait(10) { r.sup.tickNow(); return r.offer == nil }, "the offer ends with the dialog")
    // the next start with the same launch asks again: offered (popup and card), never auto-pressed
    r.sup.restartCold()
    #expect(r.wait(60) { r.sup.tickNow(); return r.starts.count == 2 && r.offer != nil }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.sup.mainPopupItem() != nil, "the popup is offered again")
    #expect(r.autoConfirms == 0, "no Enter by itself on the next start: \(r.audit)")
  }

  // MARK: nothing pressed

  /// A forged answer, a phone that is not paired, an old signature, another dialog's id, another thread's card: nothing is pressed.
  @Test(arguments: ["unpaired", "oldts", "otherDialog", "otherThread"])
  func aProofThatDoesNotCheckOutPressesNothing(what: String) throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.direct, scenario: "dev-dialog-keys.sh", env: keyedEnv(keys), launchConfirmed: false)
    defer { r.teardown() }
    let owner = TestOwner()
    if what != "unpaired" { try r.pairPhone(owner) }
    r.start()
    let o = try #require(r.waitForOffer(), "audit: \(r.audit)")
    switch what {
    case "oldts": try r.tap(o, owner: owner, choice: 0, control: "ctl_1", tsOffset: -20 * 60)
    case "otherDialog": try r.tap(o, owner: owner, choice: 0, control: "ctl_1", dialogId: "Wq5Lm8ZtRx3Cv9PkNa2HdB")
    case "otherThread": try r.tap(o, owner: owner, choice: 0, control: "ctl_1", thread: "trip")
    default: try r.tap(o, owner: owner, choice: 0, control: "ctl_1")
    }
    #expect(r.wait(10) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" }, "no result")
    #expect(r.result?["outcome"] as? String == "nothing_pressed", "\(String(describing: r.result))")
    for _ in 0..<3 {
      usleep(150_000)
      r.sup.tickNow()
    }
    #expect(keys.presses.isEmpty, "a key was sent: \(keys.keys)")
    #expect(r.config.confirmedLaunch == nil)
    #expect(r.offer?.id == o.id, "the card is still waiting")
  }

  /// tmux, except that once the offer stands the pane reads as another screen: the key is not sent (the fresh look before the key).
  @Test(.enabled(if: Rig.hasTmux))
  func aScreenThatChangedBeforeTheKeyGetsNoKey() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", launchConfirmed: false)
    defer { r.teardown() }
    let swap = r.root + "/swap"
    let sends = r.root + "/sends"
    let shim = r.root + "/tmux-swap-shim"
    try """
    #!/bin/bash
    for a in "$@"; do
      case "$a" in
        send-keys) echo x >> '\(sends)' ;;
        capture-pane) if [ -e '\(swap)' ]; then printf ' > working\\n'; exit 0; fi ;;
      esac
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()
    let owner = TestOwner()
    try r.pairPhone(owner)
    // No ticking of its own: the supervisor looks only when this test says so. A screen without the warning ends the offer after two
    // looks, so a timer ticking between the swap and the tap (a slow Mac gives it all the time it wants) would end the offer first and
    // the tap would be left unread for ever.
    r.sup.start()
    let o = try #require(r.waitForOffer(40), "audit: \(r.audit)")
    FileManager.default.createFile(atPath: swap, contents: Data())
    try r.tap(o, owner: owner, choice: 0, control: "ctl_1")
    #expect(r.wait(30) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" }, "no result")
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "screen_changed", "\(String(describing: r.result))")
    #expect(!FileManager.default.fileExists(atPath: sends), "no key was sent")
    #expect(r.config.confirmedLaunch == nil)
    // L14: the owner's own tap pressed nothing, so the offer is over; once the warning reads as itself again the next look makes a new id and a new card
    unlink(swap)
    #expect(r.wait(40) { r.sup.tickNow(); return r.offer.map { $0.id != o.id } ?? false }, "no new offer: \(String(describing: r.offer)), audit: \(r.audit)")
  }
}

/// The same 64-byte signature spelled another way: the last base64url character carries four bits the signature does not use, and a
/// decoder ignores them. It still verifies; only its text differs.
func respelledSignature(_ osig: String) -> String {
  let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
  var chars = Array(osig)
  guard let last = chars.popLast(), let i = alphabet.firstIndex(of: last) else { return osig }
  return String(chars) + String(alphabet[i ^ 1])
}

extension DevChannelsCardTests {
  /// One signed tap is used once, however its signature is spelled. A tap that pressed nothing (the clients could not be read, so the owner
  /// may be typing) is used, so a copy whose signature is written another way presses nothing either, and the used tap is on disk.
  @Test(.enabled(if: Rig.hasTmux))
  func aRespelledCopyOfAUsedTapPressesNothing() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-keys.sh", launchConfirmed: false)
    defer { r.teardown() }
    let block = r.root + "/block"
    let sends = r.root + "/sends"
    let shim = r.root + "/tmux-block-shim"
    try """
    #!/bin/bash
    for a in "$@"; do
      case "$a" in
        send-keys) echo x >> '\(sends)' ;;
        list-clients) if [ -e '\(block)' ]; then echo 'list-clients: broken' >&2; exit 1; fi ;;
      esac
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()
    let owner = TestOwner()
    try r.pairPhone(owner)
    r.start()
    let o = try #require(r.waitForOffer(40), "audit: \(r.audit)")
    FileManager.default.createFile(atPath: block, contents: Data())
    var first = try r.tap(o, owner: owner, choice: 0, control: "ctl_1")
    #expect(r.wait(30) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" }, "no result")
    #expect(r.result?["outcome"] as? String == "nothing_pressed", "\(String(describing: r.result))")
    unlink(block)
    // L14: a verified tap that pressed nothing ends the offer: the next look makes a new id (the copy below is for the OLD one)
    #expect(r.wait(40) { r.sup.tickNow(); return r.offer.map { $0.id != o.id } ?? false }, "no new offer: \(String(describing: r.offer))")
    var proof = try #require(first["proof"] as? [String: Any])
    let osig = try #require(proof["osig"] as? String)
    proof["osig"] = respelledSignature(osig)
    first["proof"] = proof
    first["control_id"] = "ctl_2"
    try r.writeAnswerRaw(first)
    #expect(r.wait(30) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_2" }, "no result for the copy")
    // the offer it was signed for is gone (a new id stands), so the copy is for nothing on the pane; it is in the used list besides
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && ["unverified", "already_answered"].contains(r.result?["reason"] as? String ?? ""), "\(String(describing: r.result))")
    #expect(!FileManager.default.fileExists(atPath: sends), "the respelled copy pressed a key")
    let used = DialogProofsUsed.read(path: r.generalDir + "/" + DialogProofsUsed.mainFileName)
    #expect(used.count == 1 && used.first?.hasPrefix(o.id + "|") == true, "the used tap is not on disk: \(used)")
  }
}
