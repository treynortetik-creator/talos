import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Several questions at once on a thread session's pane, end to end on a real private tmux server: `pane-tabs.sh` draws the REAL 2.1.332 captures and
/// moves between them only on the keys measured there. One offer carries every tab; one signed tap fills them and submits.
@Suite("Several questions on a thread", .enabled(if: Rig.hasTmux))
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
}
