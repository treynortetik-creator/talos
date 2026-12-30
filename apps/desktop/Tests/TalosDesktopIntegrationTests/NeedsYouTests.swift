import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Needs-you prompts, the Mac side: a known dialog on a worker's pane is offered in `workers.json`, a tap's answer (a file from the
/// bridge) is turned into arrows and Enter, and the Mac says what it pressed. Real private tmux server; the screens are the REAL Claude
/// Code 2.1.319 dialogs (Fixtures/real-2.1.319/needs-you-capture) drawn by `dialog-real.sh`, which moves its cursor on Up and Down,
/// ignores digits, and confirms on Enter, as the captures show the real Select doing. The owner's tmux, Claude config and bridge are
/// never touched.
final class KeyLog: @unchecked Sendable {
  let path: String
  init() { path = TestTemp.base + "keys-\(UUID().uuidString.prefix(8)).log" }
  var keys: [String] { completeLines(path) }
  /// What the pane received that is not the pointer line: the arrows and Enters (a normal session's typed text is `CHAR:` and the Enter
  /// after it, which only follow once the dialog is gone).
  var presses: [String] { keys.filter { ["UP", "DOWN", "ENTER"].contains($0) } }
  func remove() { unlink(path) }
}

final class OpenSpy: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  func opened(_ t: String) { lock.withLock { items.append(t) } }
  var all: [String] { lock.withLock { items } }
}

/// The owner's phone, as the Mac knows it from devices.json: a P-256 key whose id is the bridge's device id. It signs the tap exactly as the
/// bridge's proof says (the text signed is "talos-owner/v1\n" + device_id + "\n" + sha256Hex(signed)).
struct TestOwner {
  let key = P256.Signing.PrivateKey()
  var deviceId: String { DeviceKeys.deviceId(of: key.publicKey) }
  var jwk: [String: String] {
    let x963 = key.publicKey.x963Representation
    func b64(_ d: Data) -> String { d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") }
    return ["kty": "EC", "crv": "P-256", "x": b64(x963.subdata(in: 1..<33)), "y": b64(x963.subdata(in: 33..<65))]
  }
  func entry(revoked: String? = nil) -> [String: Any] {
    var e: [String: Any] = ["id": deviceId, "name": "Test phone", "pubkey_jwk": jwk, "pinned_at": "2026-11-01T00:00:00.000Z"]
    if let revoked { e["revoked_at"] = revoked }
    return e
  }
  static func hex(_ s: String) -> String { SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined() }
  static func json(_ o: Any) -> String { String(decoding: (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data(), as: UTF8.self) }
  func osig(_ signed: String) -> String {
    let input = "talos-owner/v1\n\(deviceId)\n\(Self.hex(signed))"
    let sig = (try? key.signature(for: Data(input.utf8)).rawRepresentation) ?? Data()
    return sig.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }
}

/// What a test changes in a proof it builds.
struct ProofEdit {
  var subject: String??
  var options: [String]?
  var kind: String?
  var dialogId: String?
  var thread: String?
  var action: String = "primary"
  var tsOffset: Double = 0
  /// A free-text answer's words, signed into the frame (`text`), and what the card binds as its free-text option (nil: the offer's own).
  var text: String?
  var freeText: Int??
  /// An answer to several questions: what the owner signs per tab (`answers`), and what the card binds as `questions` (nil: the offer's own).
  var answers: [[String: Any]]?
  var questions: [AskedTab]?
  /// What a high-risk card's binding also covers: its risk and its warning (nil: the card says neither).
  var risk: String?
  var warning: String?
}

extension WorkerRig {
  var answerPath: String { talosHome + "/workers/trip/dialog-answer.json" }
  var resultPath: String { talosHome + "/workers/trip/dialog-result.json" }
  var devicesPath: String { talosHome + "/devices.json" }
  var offer: DialogOffer? { entry("trip")?.dialog }

  /// devices.json as the bridge writes it.
  func writeDevices(_ devices: [[String: Any]]) throws {
    try JSONSerialization.data(withJSONObject: ["version": 1, "devices": devices]).write(to: URL(fileURLWithPath: devicesPath), options: .atomic)
  }

  /// An answer file for `offer`, signed by `owner`, with the card binding the bridge would have made from it (`edit` changes what the card
  /// says or what was signed, the signature still being a valid one for what it covers).
  @discardableResult
  func writeAnswer(
    _ offer: DialogOffer, owner: TestOwner, choice: Int?, control: String, edit: ProofEdit = ProofEdit(), open: Bool = false,
    dialogId: String? = nil, displayLabel: String? = nil, at: Double = Date().timeIntervalSince1970
  ) throws -> [String: Any] {
    let cardId = "c_01JBF3V7Q8K2M4N6P8R0S2T403"
    let id = edit.dialogId ?? offer.id
    var payload: [String: Any] = [
      "dialog_id": id, "dialog_kind": edit.kind ?? offer.kind.rawValue, "expires_at": offer.expires_at, "options": edit.options ?? offer.options,
      "thread": edit.thread ?? "trip",
    ]
    var subject: String? = offer.subject
    if let changed = edit.subject { subject = changed }
    payload["subject"] = subject.map { $0 as Any } ?? NSNull()
    if let f = edit.freeText ?? offer.free_text { payload["free_text"] = f }
    if let q = edit.questions ?? offer.questions {
      payload["questions"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(q))
    }
    var card: [String: Any] = [
      "id": cardId, "kind": "dialog", "thread_id": edit.thread ?? "trip", "payload": payload, "title": "Trust this folder?", "primary_label": "Answer",
    ]
    if let risk = edit.risk { card["risk"] = risk }
    if let warning = edit.warning { card["warning"] = warning }
    let binding = TestOwner.json(card)
    var frame: [String: Any] = [
      "type": "card.resolve", "v": 1, "id": "01JBF3V7Q8K2M4N6P8R0S2T4AA", "card_id": cardId, "action": edit.action, "device_id": owner.deviceId,
      "payload_hash": "sha256:" + TestOwner.hex(binding), "ts": ISOTime.string(Date().timeIntervalSince1970 + edit.tsOffset),
    ]
    if let choice { frame["choice"] = choice }
    if let text = edit.text { frame["text"] = text }
    if let answers = edit.answers { frame["answers"] = answers }
    let signed = TestOwner.json(frame)
    var o: [String: Any] = [
      "v": 2, "dialog_id": dialogId ?? offer.id, "label": displayLabel ?? (choice.map { offer.options[$0] } ?? (edit.answers == nil ? "Open on the Mac" : DialogOffer.submitLabel)), "by": "Test phone",
      "at": ISOTime.string(at), "control_id": control,
      "proof": ["signed": signed, "osig": owner.osig(signed), "device_id": owner.deviceId, "binding": binding],
    ]
    if edit.answers != nil { o["action"] = "answers" } else if open { o["action"] = "open" } else if let choice { o["choice"] = choice }
    try writeRaw(o)
    return o
  }

  func writeRaw(_ o: [String: Any]) throws {
    try FileManager.default.createDirectory(atPath: talosHome + "/workers/trip", withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: answerPath), options: .atomic)
  }

  var result: [String: Any]? {
    FileManager.default.contents(atPath: resultPath).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
  }
  func resultControl() -> String? { result?["control_id"] as? String }
}

@Suite("Needs-you prompts: the answer path", .enabled(if: Rig.hasTmux))
struct NeedsYouTests {
  /// A rig on `dialog-real.sh`. `ackWait` is long unless a test is about the line: no card is made here, and the line must not interfere.
  /// devices.json lists `owner` unless a test says otherwise.
  private func make(
    _ dlg: String, _ extra: [String: String] = [:], ackWait: Double = 600, scenario: String = "dialog-real.sh", owner: TestOwner? = nil
  ) throws -> (WorkerRig, KeyLog, NoticeLog, TestOwner) {
    let keys = KeyLog()
    var env = ["FAKE_DLG": dlg, "FAKE_DLG_KEYLOG": keys.path]
    env.merge(extra) { _, b in b }
    let r = try WorkerRig(scenario: scenario, extraEnv: env)
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.cardAckWait = ackWait }
    let o = owner ?? TestOwner()
    try r.writeDevices([o.entry()])
    return (r, keys, log, o)
  }

  private func offered(_ r: WorkerRig) throws -> DialogOffer {
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.offer != nil }, "no dialog offered: \(r.why("trip")) \(r.mgr.needsYou())")
    return try #require(r.offer)
  }

  private func nothing(_ r: WorkerRig, _ keys: KeyLog, reason: String?, control: String = "ctl_1", sourceLocation: SourceLocation = #_sourceLocation) {
    #expect(r.wait(15) { r.resultControl() == control }, "no result: \(keys.keys)", sourceLocation: sourceLocation)
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["source"] as? String == "card" && r.result?["v"] as? Int == 1, "\(String(describing: r.result))", sourceLocation: sourceLocation)
    if let reason { #expect(r.result?["reason"] as? String == reason, "\(String(describing: r.result))", sourceLocation: sourceLocation) }
    #expect(keys.keys.isEmpty, "a key was sent: \(keys.keys)", sourceLocation: sourceLocation)
  }

  @Test(arguments: [
    ("trust", 1, ["DOWN", "ENTER"], "Yes, I trust this folder"), ("mcp", 0, ["UP", "UP", "ENTER"], "Use this MCP server"),
    ("bypass", 1, ["DOWN", "ENTER"], "Yes, I accept"), ("dev", 0, ["ENTER"], "I am using this for local development"),
  ])
  func aSignedTapIsArrowsAndEnterAndTheSessionContinues(dlg: String, choice: Int, expected: [String], label: String) throws {
    let (r, keys, _, owner) = try make(dlg)
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    // the words at the top of the file are for display (here they say the other row): the Mac presses from what was signed
    try r.writeAnswer(o, owner: owner, choice: choice, control: "ctl_1", displayLabel: dlg == "trust" ? "No, exit" : nil)
    #expect(r.wait(15) { r.result != nil }, "no result: \(keys.keys)")
    let res = try #require(r.result)
    #expect(res["v"] as? Int == 1 && res["source"] as? String == "card" && res["outcome"] as? String == "pressed")
    #expect(res["choice"] as? Int == choice && res["label"] as? String == label && res["reason"] == nil)
    #expect(res["dialog_id"] as? String == o.id && res["control_id"] as? String == "ctl_1")
    #expect(res["at"] is String)
    // The result can be written before the fake tmux has logged the keys it was sent, so wait for the log to catch up.
    _ = r.wait(5) { keys.keys.count >= expected.count }
    #expect(keys.keys == expected, "arrows and one Enter, nothing else (no digit): \(keys.keys)")
    // the answer file is taken, and the session carries on: its input box, ready, the pointer typed once
    #expect(!FileManager.default.fileExists(atPath: r.answerPath))
    #expect(r.wait(15) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.wait(10) { r.typedLines.count == 1 })
    #expect(r.wait(10) { r.offer == nil })
  }

  /// 5. A replay: the same proof again, or a proof for an older dialog: once per dialog id.
  @Test func aReplayPressesNothingAndOnceIsAllADialogGets() throws {
    let (r, keys, _, owner) = try make("trust", ["FAKE_DLG_STICKY": "1"])  // the dialog stays after the Enter, so there is something to replay onto
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    // a proof for another (an older) sighting of a dialog with the same words
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_0", edit: ProofEdit(dialogId: "Aq5Lm8ZtRx3Cv9PkNa2HdB"), dialogId: "Aq5Lm8ZtRx3Cv9PkNa2HdB")
    nothing(r, keys, reason: nil, control: "ctl_0")
    // the real one
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")
    #expect(r.wait(15) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "pressed")
    #expect(keys.keys == ["DOWN", "ENTER"])
    // the same file again: the same control id, ignored
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")
    #expect(r.wait(15) { !FileManager.default.fileExists(atPath: r.answerPath) }, "taken, not left to be read every second")
    for _ in 0..<3 { r.mgr.tickOnce() }
    #expect(keys.keys == ["DOWN", "ENTER"] && r.result?["outcome"] as? String == "pressed")
    // another valid proof for the same dialog: already answered
    try r.writeAnswer(o, owner: owner, choice: 0, control: "ctl_2")
    #expect(r.wait(15) { r.resultControl() == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && ["already_answered", "unverified"].contains(r.result?["reason"] as? String ?? ""), "\(String(describing: r.result))")
    #expect(keys.keys == ["DOWN", "ENTER"], "\(keys.keys)")
  }

  @Test func aLoginScreenIsOfferedWithNoKeysAndOnlyTheOwnersOpenStartsTheSignIn() throws {
    let (r, keys, _, owner) = try make("login")
    defer { r.teardown(); keys.remove() }
    let spy = OpenSpy()
    r.mgr.openSignIn = { spy.opened($0); return true }
    let o = try offered(r)
    #expect(o.kind == .login && o.options.isEmpty && o.cursor == nil && o.subject == nil)
    try r.writeAnswer(o, owner: TestOwner(), choice: nil, control: "ctl_forged", open: true)
    nothing(r, keys, reason: "unverified", control: "ctl_forged")
    #expect(spy.all.isEmpty)
    try r.writeAnswer(o, owner: owner, choice: nil, control: "ctl_1", open: true)
    #expect(r.wait(15) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "opened" && r.result?["source"] as? String == "card")
    #expect(spy.all == ["trip"])
    #expect(keys.keys.isEmpty, "\(keys.keys)")
  }

  /// The lookalike. The offered dialog is answered in the pane and another takes its place that reads exactly the same (same kind, same
  /// server name, same rows, the cursor where it was). The Mac saw the screen change in between. A tap signed for the dialog the card
  /// showed must not be pressed onto the one that replaced it: nothing is pressed, and what holds still next is a new sighting, a new id.
  @Test func aTapNeverLandsOnADialogThatReplacedTheOneOffered() throws {
    let (r, keys, _, owner) = try make("mcp", ["FAKE_DLG_AGAIN": "same"])
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    let offeredScreen = r.tmuxCmd(["capture-pane", "-p", "-J", "-t", "=t-trip:"]).out
    r.mgr.tune { $0.dialogSettle = 60 }  // the window (5 s in the app) in which the old offer still stands
    // the owner moves the cursor and answers in the pane: the Mac sees the screen change, then the second dialog is drawn
    #expect(r.tmuxCmd(["send-keys", "-t", "=t-trip:", "Up"]).ok)
    #expect(r.wait(5) { r.tmuxCmd(["capture-pane", "-p", "-J", "-t", "=t-trip:"]).out != offeredScreen }, "control: the Up never showed")
    r.mgr.tickOnce()  // a look at the changed screen
    r.ownerPressesEnter("trip")
    #expect(r.wait(5) { keys.keys == ["UP", "ENTER"] && r.tmuxCmd(["capture-pane", "-p", "-J", "-t", "=t-trip:"]).out == offeredScreen }, "control: the second dialog reads as the first did: \(keys.keys)")
    #expect(r.offer?.id == o.id, "control: the old offer still stands")
    try r.writeAnswer(o, owner: owner, choice: 2, control: "ctl_1")  // the row the cursor is on: one Enter would answer the second dialog
    #expect(r.wait(15) { r.resultControl() == "ctl_1" }, "no result: \(keys.keys)")
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "screen_changed", "\(String(describing: r.result))")
    #expect(keys.keys == ["UP", "ENTER"], "a key went onto the dialog that replaced the offered one: \(keys.keys)")
    #expect(r.mgr.popupOffers().isEmpty, "the popup still shows a button that can only say the screen changed")
    // the second dialog, once it has held still, is its own sighting, and a tap for THAT one presses
    r.mgr.tune { $0.dialogSettle = 0.5 }
    #expect(r.wait(15) { r.offer != nil && r.offer?.id != o.id }, "no new sighting: \(String(describing: r.offer?.id))")
    let next = try #require(r.offer)
    try r.writeAnswer(next, owner: owner, choice: 2, control: "ctl_2")
    #expect(r.wait(15) { r.resultControl() == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "pressed", "\(String(describing: r.result))")
    #expect(keys.keys == ["UP", "ENTER", "ENTER"], "\(keys.keys)")
  }

  /// A signed tap that pressed nothing (the owner was typing at the pane) does not press after the app relaunches either: a copy of that
  /// answer dropped in again, under a new control id, must not press what the owner was told was not pressed. The dialog the new copy
  /// finds is a new sighting under a new id, so the old tap applies to nothing (and is in the used list besides).
  @Test func aSignedProofThatPressedNothingStillPressesNothingAfterARelaunch() throws {
    let (r, keys, _, owner) = try make("trust")
    defer { r.teardown(); keys.remove() }
    r.mgr.tune { $0.clientQuiet = 60 }
    let o = try offered(r)
    r.mgr.tune { $0.dialogSettle = 60 }  // the client's attach may redraw the pane; the offer is the one the tap meets
    let client = try r.attachClient()
    var first = try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")
    nothing(r, keys, reason: nil)
    client.terminate()
    client.waitUntilExit()
    try #require(r.wait(10) { r.fileOnDisk?.threads["trip"]?.dialog?.id == o.id }, "the offer is not in workers.json")  // one heartbeat with the offer
    r.mgr.detach()
    let again = r.makeManager()
    r.trackNotices(NoticeLog(), on: again)
    again.tune { $0.cardAckWait = 600 }
    r.firstTick(again)
    again.startTicking()
    #expect(r.wait(10) { again.needsYou()["trip"] != nil && again.popupOffers().count == 1 }, "re-adopted: \(r.why("trip"))")
    #expect(again.snapshot().threads["trip"]?.dialog?.id != o.id, "the relaunch kept the id from the file")
    first["control_id"] = "ctl_2"
    try r.writeRaw(first)
    #expect(r.wait(15) { r.resultControl() == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "unverified", "\(String(describing: r.result))")
    #expect(keys.keys.isEmpty, "the replayed tap pressed: \(keys.keys)")
  }

  /// The tap is on disk as used before any key is sent. When that cannot be written (here a folder stands where the file goes), nothing
  /// is pressed: a press the Mac could not record could be repeated after a relaunch.
  @Test func aTapThatCannotBeRecordedAsUsedPressesNothing() throws {
    let (r, keys, _, owner) = try make("trust")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    try FileManager.default.createDirectory(
      atPath: r.talosHome + "/workers/trip/" + DialogProofsUsed.fileName, withIntermediateDirectories: true)
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")
    nothing(r, keys, reason: nil)
  }

  /// A server name the question wrapped over two rows is a subject (and a card) only when the thread folder's own `.mcp.json` defines exactly
  /// that name: not from the screen alone, and not with another name there.
  @Test func aWrappedMcpNameIsOfferedOnlyWhenTheFoldersMcpJsonDefinesExactlyThatName() throws {
    let (r, keys, _, _) = try make("mcpwrap")
    defer { r.teardown(); keys.remove() }
    try #"{"mcpServers":{"first-server-name-wrapped-a":{"command":"x"},"other":{"command":"y"}}}"#.write(toFile: r.agentDir + "/.mcp.json", atomically: true, encoding: .utf8)
    let o = try offered(r)
    #expect(o.kind == .mcpConsent && o.subject == "first-server-name-wrapped-a", "\(String(describing: o.subject))")
    #expect(NeedsYouPopupContent.make(NeedsYouPopupItem(thread: "trip", threadName: "Trip", dialog: o)).title == "Use first-server-name-wrapped-a?")
    let (r2, keys2, log2, _) = try make("mcpwrap")
    defer { r2.teardown(); keys2.remove() }
    try #"{"mcpServers":{"first-server-name":{"command":"x"}}}"#.write(toFile: r2.agentDir + "/.mcp.json", atomically: true, encoding: .utf8)
    r2.mgr.startTicking()
    try r2.wake("trip")
    #expect(r2.wait(15) { log2.all.count == 1 }, "no line: \(r2.mgr.needsYou())")
    #expect(r2.offer == nil, "a half of the name is not a subject: \(String(describing: r2.offer))")
  }

  /// The HARD RULE: this answers a safety question, so only the owner's signed tap does. "No, exit" ends the session as the owner's
  /// answer, failed with its own words, never a crash, no retry.
  @Test func theBypassDisclaimerTakesOnlyTheOwnersSignedTapAndANoStopsTheSessionCleanly() throws {
    let (r, keys, log, owner) = try make("bypass")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    #expect(o.kind == .bypass && o.subject == nil && o.options == ["No, exit", "Yes, I accept"] && o.cursor == 0)
    #expect(keys.keys.isEmpty && log.all.isEmpty, "offering it presses nothing and, inside the card window, says nothing")
    let c = NeedsYouPopupContent.make(NeedsYouPopupItem(thread: "trip", threadName: "Trip", dialog: o))
    #expect(c.buttons.map(\.text) == ["No, exit", "Yes, I accept"])
    // an answer anything else could write
    try r.writeRaw(["v": 2, "dialog_id": o.id, "choice": 1, "label": o.options[1], "by": "an agent", "at": ISOTime.string(Date().timeIntervalSince1970), "control_id": "ctl_a"])
    #expect(r.wait(15) { !FileManager.default.fileExists(atPath: r.answerPath) }, "taken")
    for _ in 0..<3 { r.mgr.tickOnce() }
    #expect(r.result == nil && keys.keys.isEmpty)
    try r.writeAnswer(o, owner: TestOwner(), choice: 1, control: "ctl_b")
    nothing(r, keys, reason: "unverified", control: "ctl_b")
    // a card signed for another kind of dialog, or other rows
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_c", edit: ProofEdit(kind: "mcp_consent"))
    nothing(r, keys, reason: "unverified", control: "ctl_c")
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_d", edit: ProofEdit(options: ["No, exit", "Yes, I accept", "Always"]))
    nothing(r, keys, reason: "unverified", control: "ctl_d")
    try r.writeAnswer(o, owner: owner, choice: 0, control: "ctl_1")
    #expect(r.wait(15) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["label"] as? String == "No, exit")
    #expect(r.wait(15) { r.state("trip") == "failed" }, "\(r.why("trip"))")
    let e = try #require(r.entry("trip")?.error)
    #expect(e.code == "start_failed" && e.detail == WorkerManager.declinedExitText(.bypass))
    #expect(r.entry("trip")?.restarts.isEmpty == true, "not a crash")
    for _ in 0..<4 { r.mgr.tickOnce() }
    #expect(r.state("trip") == "failed", "it does not start itself again")
    #expect(keys.keys == ["ENTER"])
  }

  @Test func aLinkedWorkerFolderIsNeitherReadNorWritten() throws {
    let (r, keys, _, owner) = try make("trust")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    // the thread's folder becomes a link to somewhere else, with a good answer in it
    let elsewhere = r.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    let real = r.talosHome + "/workers/trip"
    try FileManager.default.moveItem(atPath: real, toPath: r.root + "/moved")
    try FileManager.default.createSymbolicLink(atPath: real, withDestinationPath: elsewhere)
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")  // lands in `elsewhere`
    for _ in 0..<8 { r.mgr.tickOnce() }
    #expect(keys.keys.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: elsewhere + "/dialog-result.json"), "a result written through the link")
    #expect(FileManager.default.fileExists(atPath: elsewhere + "/dialog-answer.json"), "an answer taken through the link")
  }

  @Test func aRecordReadBackFromDiskIsNeverPressedOn() throws {
    let (r, keys, _, owner) = try make("trust")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    try #require(r.wait(10) { r.fileOnDisk?.threads["trip"]?.dialog?.id == o.id })
    r.mgr.detach()
    // planted while the app is down: no subject, which would switch the subject re-check off
    let url = URL(fileURLWithPath: r.talosHome + "/workers.json")
    var root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    var threads = try #require(root["threads"] as? [String: Any])
    var trip = try #require(threads["trip"] as? [String: Any])
    var planted = try #require(trip["dialog"] as? [String: Any])
    planted["subject"] = NSNull()
    trip["dialog"] = planted
    threads["trip"] = trip
    root["threads"] = threads
    try JSONSerialization.data(withJSONObject: root).write(to: url)
    var forged = o
    forged.subject = nil
    let again = r.makeManager()
    r.trackNotices(NoticeLog(), on: again)
    again.tune {
      $0.cardAckWait = 600
      $0.dialogSettle = 60  // this process has not yet seen the screen hold still
    }
    r.firstTick(again)
    again.startTicking()
    #expect(r.wait(5) { r.offer != nil }, "control: the planted record was adopted")
    #expect(r.offer?.subject == nil, "control: it is the planted one")
    try r.writeAnswer(forged, owner: owner, choice: 1, control: "ctl_1")  // a valid proof for what was planted
    for _ in 0..<6 { again.tickOnce() }
    #expect(keys.keys.isEmpty, "pressed on a record only read from disk: \(keys.keys)")
    #expect(FileManager.default.fileExists(atPath: r.answerPath), "left for when this process has seen the dialog")
    #expect(r.result == nil)
    again.tune { $0.dialogSettle = 0.5 }
    nothing(r, keys, reason: "unverified")
    let fresh = try #require(r.offer)
    #expect(fresh.id != o.id && fresh.subject == o.subject && fresh.subject != nil, "the screen's own read, under a new id")
    // a tap for what the screen shows does press
    try r.writeAnswer(fresh, owner: owner, choice: 1, control: "ctl_2")
    #expect(r.wait(15) { r.resultControl() == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "pressed")
    #expect(keys.keys == ["DOWN", "ENTER"])
  }
}
