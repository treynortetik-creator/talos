import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Several questions at once on a thread session's pane, end to end on a real private tmux server: `pane-tabs.sh` draws the REAL 2.1.332 captures and
/// moves between them only on the keys measured there. One offer carries every tab; one signed tap fills them and submits.
@Suite("Several questions on a thread", .serialized, .enabled(if: Rig.hasTmux))
struct PaneTabsThreadTests {
  /// The bridge's word that it would make a card for this thread (`tabs-wanted.json`), as of `age` seconds ago.
  static func bridgeWantsTabs(talosHome: String, thread: String, at: Date = Date()) throws {
    let dir = talosHome + "/workers/" + thread
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let body = ["v": 1, "thread_id": thread, "at": ISO8601DateFormatter().string(from: at)] as [String: Any]
    try JSONSerialization.data(withJSONObject: body).write(to: URL(fileURLWithPath: dir + "/tabs-wanted.json"), options: .atomic)
  }

  private func make(_ extra: [String: String] = [:], wanted: Bool = true) throws -> (WorkerRig, KeyLog, NoticeLog, TestOwner) {
    let keys = KeyLog()
    var env = ["FAKE_DLG_KEYLOG": keys.path]
    env.merge(extra) { _, b in b }
    let r = try WorkerRig(scenario: "pane-tabs.sh", extraEnv: env)
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.cardAckWait = 600 }
    let o = TestOwner()
    try r.writeDevices([o.entry()])
    if wanted { try Self.bridgeWantsTabs(talosHome: r.talosHome, thread: "trip") }
    return (r, keys, log, o)
  }

  private func offered(_ r: WorkerRig) throws -> DialogOffer {
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(30) { r.offer != nil }, "no offer: \(r.why("trip")) \(r.mgr.needsYou())")
    return try #require(r.offer)
  }

  static let walk = ["LEFT", "RIGHT", "RIGHT", "LEFT", "LEFT"]
  static var given: [[String: Any]] { [["choice": 1], ["choice": 3, "text": "extra large please"], ["choice": 0]] }

  @Test func everyTabIsOnOneOfferReadWithArrowsOnlyOnceAndThereIsNoPopupOrLine() throws {
    let (r, keys, log, _) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    #expect(o.kind == .agentQuestion && o.subject == nil && o.options.isEmpty && o.free_text == nil && o.isValid)
    let q = try #require(o.questions)
    #expect(q.map(\.header) == ["Color", "Size", "Shape"])
    #expect(q.map(\.question) == ["Which color do you prefer?", "Which size do you want?", "Which shape should it be?"])
    #expect(q[1].options == ["Small", "Medium", "Large", "Other\u{2026}"] && q[1].free_text == 3)
    #expect(r.wait(3) { WorkersFile.decode((try? Data(contentsOf: URL(fileURLWithPath: r.talosHome + "/workers.json"))) ?? Data())?.threads["trip"]?.dialog == o })
    #expect(r.mgr.popupOffers().isEmpty, "the popup cannot answer several questions")
    // timing-ok: a negative window: the same tabs, still there, are not read again and nothing is said
    usleep(1_500_000)
    #expect(keys.keys == Self.walk && r.offer?.id == o.id && log.all.isEmpty, "\(keys.keys) \(log.all)")
  }

  /// A person's tmux client is on the pane, quiet or not: no arrow is pressed under their eyes. Once it has gone, the tabs are read.
  @Test func noArrowIsPressedWhileAPersonsTmuxClientIsAttached() throws {
    let (r, keys, log, _) = try make()
    defer { r.teardown(); keys.remove() }
    // a client that has typed nothing for a while, and time to attach before the tabs have held still
    r.mgr.tune {
      $0.clientQuiet = 0
      $0.dialogSettle = 4
    }
    r.mgr.startTicking()
    try r.wake("trip")
    let client = try PaneClient(r, thread: "trip")
    defer { client.stop() }
    #expect(r.wait(20) { client.listed() }, "control: the client attached \(r.why("trip"))")
    // timing-ok: a negative window: attached, two settle times pass and nothing is pressed
    usleep(9_000_000)
    #expect(keys.keys.isEmpty && r.offer == nil, "\(keys.keys)")
    // refused is not silent: the thread is told where to answer
    #expect(log.all.contains { "\($0)".contains("asking several questions at once") && "\($0)".contains("Answer them at the Mac") }, "\(log.all)")
    client.stop()
    #expect(r.wait(30) { r.offer != nil }, "no offer once the client left: \(keys.keys)")
  }

  /// A relay or bridge that takes no such card, or a question the hook already carded: the bridge does not ask for the tabs, and no arrow goes.
  @Test func noArrowIsPressedUntilTheBridgeWantsACardOfTabs() throws {
    let (r, keys, _, _) = try make(wanted: false)
    defer { r.teardown(); keys.remove() }
    r.mgr.tune { $0.dialogSettle = 1 }
    try Self.bridgeWantsTabs(talosHome: r.talosHome, thread: "trip", at: Date().addingTimeInterval(-600))  // left by a bridge that stopped
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(30) { r.mgr.paneRows("trip")?.contains { $0.contains("Tab/Arrow keys") } == true }, "control: the tabs are up")
    // timing-ok: a negative window of several settle times with the tabs up
    usleep(4_000_000)
    #expect(keys.keys.isEmpty && r.offer == nil, "\(keys.keys)")
    try Self.bridgeWantsTabs(talosHome: r.talosHome, thread: "trip")
    #expect(r.wait(30) { r.offer != nil }, "no offer once it was wanted: \(keys.keys)")
  }

  @Test func oneSignedTapFillsEveryTabAndSubmits() throws {
    let (r, keys, _, owner) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    try r.writeAnswer(o, owner: owner, choice: nil, control: "ctl_1", edit: ProofEdit(answers: Self.given))
    #expect(r.wait(30) { r.resultControl() == "ctl_1" }, "no result: \(keys.keys)")
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["label"] as? String == "Submit answers", "\(String(describing: r.result)) \(keys.keys)")
    #expect(keys.answers == Self.walk + ["DIGIT:2", "DIGIT:4", "TEXT:extra large please", "ENTER", "DIGIT:1", "DIGIT:1"], "\(keys.keys)")
    #expect(r.wait(10) { r.offer == nil })
  }

  @Test func anUnsignedOrWrongShapedAnswerPressesNothing() throws {
    let (r, keys, _, owner) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    var other = try #require(o.questions)
    other[2].options = ["Square", "Round", "Other\u{2026}"]
    let bad: [(String, TestOwner, Int?, ProofEdit)] = [
      ("unpaired", TestOwner(), nil, ProofEdit(answers: Self.given)),
      ("another card's questions", owner, nil, ProofEdit(answers: Self.given, questions: other)),
      ("one answer short", owner, nil, ProofEdit(answers: Array(Self.given.dropLast()))),
      ("no such option", owner, nil, ProofEdit(answers: [Self.given[0], Self.given[1], ["choice": 3]])),
      ("free text with no words", owner, nil, ProofEdit(answers: [Self.given[0], ["choice": 3], Self.given[2]])),
      ("words on a plain option", owner, nil, ProofEdit(answers: [["choice": 1, "text": "x"], Self.given[1], Self.given[2]])),
      ("two lines", owner, nil, ProofEdit(answers: [Self.given[0], ["choice": 3, "text": "a\nb"], Self.given[2]])),
      ("one choice", owner, 0, ProofEdit()),
    ]
    for (i, (name, who, choice, edit)) in bad.enumerated() {
      let control = "ctl_bad\(i)"
      if choice != nil {
        // an offer of several has no option list: write the one-choice frame by hand
        var e = edit
        e.options = ["Red"]
        var withOptions = o
        withOptions.options = ["Red"]
        try r.writeAnswer(withOptions, owner: who, choice: 0, control: control, edit: e)
      } else {
        try r.writeAnswer(o, owner: who, choice: nil, control: control, edit: edit)
      }
      #expect(r.wait(20) { r.resultControl() == control }, "\(name)")
      #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "unverified", "\(name): \(String(describing: r.result))")
    }
    #expect(keys.keys == Self.walk && r.offer?.id == o.id, "\(keys.keys)")
  }

  @Test func aTapWhileTheCursorSitsInTheTextFieldTypesNothingThere() throws {
    let park = TestTemp.base + "talos-pane-swap-park-\(UUID().uuidString.prefix(8))"
    defer { unlink(park) }
    let (r, keys, _, owner) = try make(["FAKE_TABS_PARK": park])
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    FileManager.default.createFile(atPath: park, contents: Data())
    #expect(r.wait(10) { r.mgr.paneRows("trip")?.contains { $0.contains("ctrl+g to edit") } == true }, "control: the cursor is in the field")
    try r.writeAnswer(o, owner: owner, choice: nil, control: "ctl_1", edit: ProofEdit(answers: Self.given))
    #expect(r.wait(30) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed", "\(String(describing: r.result))")
    #expect(keys.keys == Self.walk, "\(keys.keys)")
  }

  /// Another ask whose first tab reads the same takes the card's place: the second tab does not match, so nothing past the first pick is sent and
  /// nothing is submitted; the card says it stopped part way, and the half-answered tabs get no new card.
  @Test func aTabThatDiffersFromTheCardStopsThereAndSubmitsNothing() throws {
    let swap = TestTemp.base + "talos-pane-swap-\(UUID().uuidString.prefix(8))"
    defer { unlink(swap) }
    let (r, keys, _, owner) = try make(["FAKE_TABS_SWAP": swap])
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    FileManager.default.createFile(atPath: swap, contents: Data())
    try r.writeAnswer(o, owner: owner, choice: nil, control: "ctl_1", edit: ProofEdit(answers: Self.given))
    #expect(r.wait(30) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "partial" && r.result?["reason"] as? String == "tabs", "\(String(describing: r.result))")
    #expect(keys.answers == Self.walk + ["DIGIT:2"], "\(keys.keys)")
    // timing-ok: a negative window: no second card and no more keys
    usleep(2_000_000)
    #expect((r.offer == nil || r.offer?.id == o.id) && keys.answers == Self.walk + ["DIGIT:2"], "\(String(describing: r.offer)) \(keys.keys)")
  }
}

/// A person's terminal attached to a thread's pane on the rig's private tmux server (`script` gives it a pty), the window pinned so attaching does
/// not redraw the fake's screen at another size. `stop` ends this one process, by its own handle.
final class PaneClient {
  private let rig: WorkerRig
  private let session: String
  private let client = Process()

  init(_ r: WorkerRig, thread: String) throws {
    rig = r
    session = WorkerSpec.tmuxName(thread)
    let deadline = Date().addingTimeInterval(20)
    while !Rig.pinWindowSize(socket: r.socket, session: session), Date() < deadline { usleep(50_000) }
    client.executableURL = URL(fileURLWithPath: "/usr/bin/script")
    client.arguments = ["-q", "/dev/null", Rig.tmuxPath!, "-L", r.socket, "-f", Rig.tmuxConf, "attach-session", "-t", "=" + session]
    client.environment = ["TERM": "xterm-256color", "PATH": "/usr/bin:/bin", "HOME": r.talosHome]
    client.standardInput = Pipe()
    client.standardOutput = FileHandle.nullDevice
    client.standardError = FileHandle.nullDevice
    try client.run()
  }

  func listed() -> Bool {
    !ProcessRunner.run([Rig.tmuxPath!, "-L", rig.socket, "list-clients", "-t", "=" + session, "-F", "#{client_activity}"], env: ["PATH": "/usr/bin:/bin"])
      .out.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  func stop() {
    guard client.isRunning else { return }
    client.terminate()
    client.waitUntilExit()
  }
}
