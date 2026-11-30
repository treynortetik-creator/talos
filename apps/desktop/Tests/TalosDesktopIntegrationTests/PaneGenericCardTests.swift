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

  @Test func aMenuNoReaderNamesIsACardForThePhoneWithNoPopupAndNothingPressedOrSaid() throws {
    let (r, keys, log, _) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    #expect(o.kind == .genericSelect && o.options == ["Copy to clipboard", "Save to file"] && o.free_text == nil && o.cursor == nil)
    #expect(o.subject == "Export conversation", "\(String(describing: o.subject))")
    #expect(r.wait(3) { WorkersFile.decode((try? Data(contentsOf: URL(fileURLWithPath: r.talosHome + "/workers.json"))) ?? Data())?.threads["trip"]?.dialog == o }, "it is in the file the bridge reads")
    // timing-ok: a negative window of several ticks
    usleep(1_500_000)
    #expect(r.mgr.popupOffers().isEmpty, "only the owner's signed tap answers it")
    let box = ResultBox()
    r.mgr.popupAnswer(thread: "trip", dialogId: o.id, action: .choose(0, label: "Copy to clipboard")) { box.value = $0 }
    #expect(r.wait(10) { box.value != nil })
    #expect(box.value == .nothing(.notOffered), "\(String(describing: box.value))")
    #expect(keys.keys.isEmpty && log.all.isEmpty, "\(keys.keys) \(log.all)")
    #expect(r.offer?.id == o.id)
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
    try r.writeAnswer(n, owner: owner, choice: 1, control: "ctl_2")
    #expect(r.wait(20) { r.resultControl() == "ctl_2" })
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["label"] as? String == "Save to file", "\(String(describing: r.result))")
    #expect(r.wait(10) { keys.answers == ["DIGIT:2"] }, "\(keys.keys)")
    // the first answer won: another device's tap presses nothing more
    try r.writeAnswer(n, owner: owner, choice: 0, control: "ctl_3")
    #expect(r.wait(20) { r.resultControl() == "ctl_3" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed", "\(String(describing: r.result))")
    #expect(keys.answers == ["DIGIT:2"], "\(keys.keys)")
  }

  /// A marked card's signature covers its risk and its warning; the Mac checks the same dialog under them and presses as for any other.
  @Test func aSignedTapOnAHighRiskCardWithItsWarningPressesThatRowsDigit() throws {
    let (r, keys, _, owner) = try make()
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    let marked = ProofEdit(risk: "high", warning: "This can change what you spend. This can delete or lose work.")
    try r.writeAnswer(o, owner: owner, choice: 1, control: "ctl_high", edit: marked)
    #expect(r.wait(20) { r.resultControl() == "ctl_high" })
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["label"] as? String == "Save to file", "\(String(describing: r.result))")
    #expect(r.wait(10) { keys.answers == ["DIGIT:2"] }, "\(keys.keys)")
  }

  /// The tap arrives while its card still stands and another screen is already up: the fresh read before the key is what refuses it. The new
  /// screen is one no reader reads, so nothing but that read can end the offer first.
  @Test func aTapForAMenuThatChangedUnderItPressesNothing() throws {
    let swap = NSTemporaryDirectory() + "talos-generic-swap-" + UUID().uuidString
    let (r, keys, _, owner) = try make(["FAKE_PANE_SWAP": swap, "FAKE_PANE_SWAP_TO": Rig.fixtures + "/../synthetic/bash-permission-garbled.txt"])
    defer { r.teardown(); keys.remove(); try? FileManager.default.removeItem(atPath: swap) }
    let o = try offered(r)
    r.mgr.tune { $0.dialogSettle = 600 }  // a screen that is gone ends its offer only after this long
    try Data().write(to: URL(fileURLWithPath: swap))
    #expect(r.wait(20) { r.tmuxCmd(["capture-pane", "-p", "-t", "=t-trip:"]).out.contains("touch hello.txt") }, "the pane never changed")
    #expect(r.offer?.id == o.id, "control: the old card still stands")
    try r.writeAnswer(o, owner: owner, choice: 0, control: "ctl_1")
    #expect(r.wait(20) { r.resultControl() == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String != "unverified" && keys.keys.isEmpty, "\(String(describing: r.result)) \(keys.keys)")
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

  @Test func withNoCardFromTheBridgeTheThreadGetsTheSameLineAsBefore() throws {
    let (r, keys, log, _) = try make(ackWait: 0)
    defer { r.teardown(); keys.remove() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { !log.all.isEmpty }, "no line: \(r.mgr.needsYou())")
    #expect(log.all.first?.text == "This thread's session is waiting on a prompt; Talos could not put it on a card, so nothing was pressed and it still waits for your answer.", "\(log.all)")
    #expect(keys.keys.isEmpty)
  }

  /// A picker the owner just opened at the keys is theirs: no card while an attached client has typed lately.
  @Test func noCardWhileSomebodyIsTypingInThePane() throws {
    let (r, keys, _, _) = try make()
    defer { r.teardown(); keys.remove() }
    r.mgr.tune { $0.clientQuiet = 60; $0.dialogSettle = 3 }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { r.tmuxCmd(["capture-pane", "-p", "-t", "=t-trip:"]).out.contains("Export conversation") })
    let client = try r.attachClient()
    defer {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    // timing-ok: a negative window past the settle time
    usleep(6_000_000)
    #expect(r.offer == nil && keys.keys.isEmpty, "\(String(describing: r.offer))")
  }

  /// Tmux that will not say who is attached is not "nobody": no card, and the thread gets its line. Once it answers, the card comes.
  @Test func noCardWhileTheClientsCannotBeReadOnAThread() throws {
    let (r, keys, log, _) = try make(ackWait: 0)
    defer { r.teardown(); keys.remove() }
    r.tmuxBin = try r.faultShim()
    _ = r.makeManager()
    r.trackNotices(log)
    r.mgr.tune { $0.cardAckWait = 0 }
    try r.fault("list-clients", "hold")
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(25) { !log.all.isEmpty }, "no line: \(r.why("trip")) \(r.mgr.needsYou())")
    // timing-ok: a negative window of several settle times with the menu up
    usleep(3_000_000)
    #expect(r.offer == nil && keys.keys.isEmpty, "\(String(describing: r.offer))")
    r.clearFault("list-clients")
    #expect(r.wait(20) { r.offer?.kind == .genericSelect }, "control: the card comes once the clients read: \(r.why("trip"))")
  }

  /// A card whose time ran out is made again under a new id, but not under the hands of somebody typing.
  @Test func anExpiredCardIsNotMadeAgainWhileSomebodyIsTyping() throws {
    let (r, keys, _, _) = try make()
    defer { r.teardown(); keys.remove() }
    r.mgr.tune { $0.cardLifetime = 8; $0.clientQuiet = 600 }
    let o = try offered(r)
    r.mgr.tune { $0.cardLifetime = 600 }  // o keeps its own time; a card that follows it cannot run out again under the test
    let client = try r.attachClient()
    defer {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    let expires = try #require(ISOTime.parse(o.expires_at))
    #expect(r.wait(30) { Date().timeIntervalSince1970 > expires }, "the card never ran out")
    // timing-ok: a negative window of several ticks past the card's time
    usleep(4_000_000)
    #expect(r.offer?.id == o.id && keys.keys.isEmpty, "\(String(describing: r.offer))")
    client.terminate()
    client.waitUntilExit()
    #expect(r.wait(30) { r.offer.map { $0.id != o.id } ?? false }, "control: it is made again once the client is gone")
  }

  // MARK: Main

  private func mainMenu(_ kind: HostKind = .tmux, flag: TypingHost.Flag? = nil) throws -> (Rig, KeyLog) {
    let keys = KeyLog()
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    let r = try Rig(kind, scenario: "pane-select.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_PANE": "generic"], timings: t)
    if let flag {
      r.wrapHost = { TypingHost($0, flag) }
      _ = r.makeSupervisor()
    }
    return (r, keys)
  }

  /// Talos's own terminal (no tmux) cannot say whether the owner is at it, and it has keys of its own: no card, no key, and the phone gets the
  /// line a menu with no card always got.
  @Test func onMainWithoutTmuxThereIsNoCardAndThePhoneGetsTheLine() throws {
    let (r, keys) = try mainMenu(.direct)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return r.screenContains("Export conversation") }, "control: the menu is up")
    #expect(r.wait(20) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains("waiting on") } }, "no line: \(r.posts) \(r.audit)")
    #expect(r.sup.status.paneDialog == nil && keys.keys.isEmpty, "\(String(describing: r.sup.status.paneDialog)) \(keys.keys)")
    #expect(!r.audit.contains("main_pane_offered"), "\(r.audit)")
  }

  @Test func noCardOnMainWhileTheClientsCannotBeRead() throws {
    let flag = TypingHost.Flag()
    flag.unreadable = true
    let (r, keys) = try mainMenu(flag: flag)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return r.screenContains("Export conversation") }, "control: the menu is up")
    #expect(!r.wait(4) { r.sup.tickNow(); return r.sup.status.paneDialog != nil }, "\(r.audit)")
    #expect(keys.keys.isEmpty)
    #expect(r.wait(20) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains("waiting on") } }, "no card and no line: \(r.posts) \(r.audit)")
    flag.unreadable = false
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.paneDialog?.kind == .genericSelect }, "control: the card comes once they read: \(r.audit)")
  }

  @Test func anExpiredCardOnMainIsNotMadeAgainWhileSomebodyIsTyping() throws {
    let flag = TypingHost.Flag()
    let (r, keys) = try mainMenu(flag: flag)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { r.sup.tickNow(); return r.sup.status.paneDialog != nil }, "audit: \(r.audit)")
    let o = try #require(r.sup.status.paneDialog)
    let jump = r.clock
    flag.clock = { jump.wallMs() / 1000 }
    flag.on = true
    r.clock.sleep(Supervisor.paneLifetime + 60)
    #expect(!r.wait(4) { r.sup.tickNow(); return r.sup.status.paneDialog.map { $0.id != o.id } ?? false }, "\(r.audit)")
    #expect(keys.keys.isEmpty)
    flag.on = false
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.paneDialog.map { $0.id != o.id } ?? false }, "control: it is made again once the typing stops")
  }


  @Test func onMainItIsAnOfferForThePhoneOnlyAndASignedTapPressesItsDigit() throws {
    let keys = KeyLog()
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    let r = try Rig(.tmux, scenario: "pane-select.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_PANE": "generic"], timings: t)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { r.sup.tickNow(); return r.sup.status.paneDialog != nil }, "audit: \(r.audit)")
    let o = try #require(r.sup.status.paneDialog)
    #expect(o.kind == .genericSelect && o.options == ["Copy to clipboard", "Save to file"] && r.sup.panePopupItem() == nil)
    let box = ResultBox()
    r.sup.popupAnswerMain(dialogId: o.id, action: .choose(0, label: "Copy to clipboard")) { box.value = $0 }
    #expect(r.wait(10) { box.value != nil })
    #expect(keys.keys.isEmpty, "\(keys.keys)")
    let owner = TestOwner()
    try r.pairPhone(owner)
    try PaneSelectMainTests.tap(r, o, owner: owner, choice: 1, control: "ctl_1")
    #expect(r.wait(25) { r.sup.tickNow(); return r.result?["control_id"] as? String == "ctl_1" })
    #expect(r.result?["outcome"] as? String == "pressed" && r.result?["label"] as? String == "Save to file", "\(String(describing: r.result))")
    #expect(r.wait(5) { keys.keys == ["DIGIT:2"] }, "\(keys.keys)")
  }
}
