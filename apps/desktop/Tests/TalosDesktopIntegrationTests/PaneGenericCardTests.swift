import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The generic menu card on a thread session's pane and on Main's: a numbered menu no other reader names is offered to the phone as a card (no Mac popup),
/// and the owner's signed tap presses ONE number key after a fresh read of that exact menu. Real private tmux server; `pane-select.sh` draws the
/// SYNTHETIC menu (../synthetic/generic-select.txt) and logs every key. That a digit picks the row at once is assumed, as for a question.
@Suite("Generic menu card", .serialized, .enabled(if: Rig.hasTmux))
struct PaneGenericCardTests {
  private func make(_ extra: [String: String] = [:], ackWait: Double = 600) throws -> (WorkerRig, KeyLog, NoticeLog, TestOwner) {
    let keys = KeyLog()
    var env = ["FAKE_PANE": "generic", "FAKE_DLG_KEYLOG": keys.path]
    env.merge(extra) { _, b in b }
    let r = try WorkerRig(scenario: "pane-select.sh", extraEnv: env)
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.cardAckWait = ackWait }
    let owner = TestOwner()
    try r.writeDevices([owner.entry()])
    return (r, keys, log, owner)
  }

  private func offered(_ r: WorkerRig) throws -> DialogOffer {
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { r.offer != nil }, "no offer: \(r.why("trip")) \(r.mgr.needsYou())")
    return try #require(r.offer)
  }

  @Test func aSignedTapPressesThatRowsDigitOnceAndAForgedOneNothing() throws {
    let (r, keys, _, owner) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    try r.writeAnswer(o, owner: TestOwner(), choice: 1, control: "ctl_forged")
    #expect(r.wait(20) { r.resultControl() == "ctl_forged" })
    #expect(r.result?["reason"] as? String == "unverified" && keys.keys.isEmpty, "\(String(describing: r.result)) \(keys.keys)")
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_words", edit: ProofEdit(text: "typed words"))
    #expect(r.wait(20) { r.resultControl() == "ctl_words" })
    #expect(r.result?["reason"] as? String == "unverified" && keys.keys.isEmpty, "a menu takes no words: \(String(describing: r.result)) \(keys.keys)")
    #expect(r.offer?.id == o.id, "a tap that did not prove itself ends nothing")
    // the owner's own tap that presses nothing (somebody is at the pane) ends that offer, and a new id follows once the pane is quiet
    r.mgr.tune { $0.clientQuiet = 600 }
    let client = try r.attachClient()
    defer {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_1")
    #expect(r.wait(20) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && keys.keys.isEmpty, "\(String(describing: r.result)) \(keys.keys)")
    client.terminate()
    client.waitUntilExit()
    #expect(r.wait(20) { r.offer.map { $0.id != o.id } ?? false }, "no new offer after the refused tap: \(String(describing: r.offer))")
    let n = try #require(r.offer)
    #expect(n.id != o.id)
    // a marked card's signature covers its risk and its warning; the Mac checks the same dialog under them and presses as for any other
    let marked = ProofEdit(risk: "high", warning: "This can change what you spend. This can delete or lose work.")
    try r.writeAnswer(n, owner: owner, choice: 1, control: "ctl_2", edit: marked)
    #expect(r.wait(20) { r.resultControl() == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["label"] as? String == "Save to file", "\(String(describing: r.result))")
    #expect(r.wait(10) { keys.answers == ["DIGIT:2"] }, "\(keys.keys)")
    // the first answer won: another device's tap presses nothing more
    try r.writeAnswer(n, owner: owner, choice: 0, control: "ctl_3")
    #expect(r.wait(20) { r.resultControl() == "ctl_3" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed", "\(String(describing: r.result))")
    #expect(keys.answers == ["DIGIT:2"], "\(keys.keys)")
  }

  /// The tap picks the row only after a fresh read of the very menu it was made for: another menu at the read, or between the two reads, gets no key.
  @Test func theDriverReadsTheMenuAgainBeforeItsOneDigit() throws {
    let menu = try String(contentsOfFile: Rig.fixtures + "/../synthetic/generic-select.txt", encoding: .utf8).components(separatedBy: "\n")
    let other = menu.map { $0.replacingOccurrences(of: "Save to file", with: "Save to disk") }
    let bound = try #require(PaneSelect.read(rows: menu)).bound
    func run(_ screens: [[String]]) -> (PaneAnswerDriver.Result, [Int]) {
      var at = 0
      var sent: [Int] = []
      let driver = PaneAnswerDriver(
        kind: .genericSelect, bound: bound, freeText: nil,
        read: {
          defer { at += 1 }
          return screens[min(at, screens.count - 1)]
        },
        typing: { nil },
        send: { step, intent in
          #expect(intent == .pane(.init(kind: .genericSelect, bound: bound)))
          if case .number(let n) = step { sent.append(n.value) } else { Issue.record("not a digit: \(step)") }
          return .sent
        },
        awake: { Double(at) }, pause: {}, echoWait: 3)
      return (driver.run(option: 1, text: nil), sent)
    }
    #expect(run([menu, menu, ["gone"]]) == (.delivered, [2]))
    #expect(run([other]) == (.changed, []))
    #expect(run([menu, other]) == (.changed, []))
    #expect(run([menu]) == (.unknown, [2]), "a digit that did not take is never called answered, and no second key goes")
  }
}
