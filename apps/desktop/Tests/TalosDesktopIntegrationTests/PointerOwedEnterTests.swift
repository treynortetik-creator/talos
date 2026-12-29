import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// An owed Enter is sent only onto our own line (docs/OPTION-C.md): the box holds exactly the pointer line, at normal intensity, on a
/// capture taken right before the send. An empty box means the text is gone, and the whole line is typed again; a lone Enter into an
/// empty box would be dropped by Claude, the pointer would be marked done, and the message would silently go to main. The fake
/// `claude` logs such an Enter (`FAKE_RV_EMPTY_ENTER_LOG`), so each test can say that none was sent. Real private tmux; never `-L talos`.
private let scenario = "review-worker.sh"
private let notes = " and my own notes"

extension WorkerRig {

  /// The Enters the fake got with nothing in its box.
  var emptyEnters: [String] { lines(root + "/empty-enter.log") }

  /// The fake with its box echo on, and the log of Enters into an empty box.
  func echoBox() {
    env["FAKE_RV_ECHO_BOX"] = "1"
    env["FAKE_RV_EMPTY_ENTER_LOG"] = root + "/empty-enter.log"
  }
}

@Suite("An owed Enter goes only onto our own line", .enabled(if: Rig.hasTmux))
struct PointerOwedEnterTests {
  private let line = "trip \(PointerTyper.text)"

  /// The CI failure (PointerOwedTests, the owner adds to our line and clears it): after a relaunch the box holds our line and the
  /// owner's notes, the owner clears it, and one redraw in the middle shows no box at all. That tick ends the draft hold; the empty
  /// box that follows used to get a lone Enter.
  @Test func aBlankFrameWhileTheOwnerClearsTheBoxDoesNotLoseTheMessage() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.echoBox()
    r.env["FAKE_RV_BLANK_BSPACE"] = "1.2"
    let shim = try r.faultShim()
    r.firstCopy("crash", tmux: shim).startTicking()
    try r.fault("Enter", "hold")
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") && r.screen().contains(PointerTyper.text) }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.owed().enter == true })
    r.appGone("crash")
    r.ownerTypes(notes)
    let m = r.comeBack()
    m.tune { $0.draftNoticeAfter = 0.5 }
    #expect(r.wait(10) { m.needsYou()["trip"] == WorkerNotice.draftKind }, "\(m.needsYou())")
    r.ownerBackspaces(PointerTyper.text.count + notes.count)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the line never went in: \(r.typedLines) \(r.screen())")
    #expect(r.typedLines.first == line, "\(r.typedLines)")
    #expect(r.emptyEnters.isEmpty, "an Enter went into an empty box: \(r.emptyEnters)")
    r.ticksPass()
    #expect(r.typedLines.count == 1, "\(r.typedLines)")
  }

  /// The app goes between the Enter and the end of that tick: the Enter went out, so the file must already say nothing is owed. It used
  /// to be written at the tick's end, and the relaunch read an empty box as "the owner cleared it" and typed the line a second time.
  /// The tick is held where it stands (the shim's `afterEnter`), the file is copied as it is then, and that copy is what the next
  /// copy of the app finds.
  @Test func anAppGoneRightAfterTheEnterDoesNotTypeTheLineAgain() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.echoBox()
    let shim = try r.faultShim()
    r.firstCopy("crash", tmux: shim).startTicking()
    try r.fault("capture-pane", "afterEnter")
    try r.wake("trip")
    #expect(r.wait(20) { FileManager.default.fileExists(atPath: r.faultDir + "/blocked") }, "the Enter never went: \(r.why("trip"))")
    #expect(r.wait(5) { r.typedLines.count == 1 }, "\(r.typedLines)")
    let atTheMoment = FileManager.default.contents(atPath: r.talosHome + "/workers.json")
    #expect(r.owed().until == nil && r.owed().enter == nil, "the Enter went out and the file still owes the pointer: \(r.owed())")
    r.clearFault("capture-pane")  // the held tick ends, and the first copy goes
    r.appGone("crash")
    try #require(atTheMoment).write(to: URL(fileURLWithPath: r.talosHome + "/workers.json"))
    _ = r.comeBack(tmux: shim)
    r.ticksPass(5)
    #expect(r.typedLines.count == 1, "the line was typed again after the relaunch: \(r.typedLines)")
    #expect(r.emptyEnters.isEmpty, "\(r.emptyEnters)")
  }

  /// The other crash point: the line is typed and the Enter has not gone. The relaunch finds our line in the box, and it is
  /// entered, once.
  @Test func anAppGoneBetweenTheTextAndTheEnterEntersTheLineOnce() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.echoBox()
    let shim = try r.faultShim()
    r.firstCopy("crash", tmux: shim).startTicking()
    try r.fault("Enter", "hold")
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") && r.screen().contains(PointerTyper.text) }, "\(r.why("trip"))")
    #expect(r.wait(5) { r.owed().enter == true })
    r.appGone("crash")
    r.clearFault("Enter")
    _ = r.comeBack(tmux: shim)
    #expect(r.wait(10) { r.typedLines.count == 1 }, "the line never went in: \(r.typedLines) \(r.screen())")
    r.ticksPass(5)
    #expect(r.typedLines == [line], "\(r.typedLines)")
    #expect(r.emptyEnters.isEmpty, "\(r.emptyEnters)")
    #expect(r.screen().components(separatedBy: "Talos:").count - 1 == 0, "the line is still in the box: \(r.screen())")
  }

  /// A flagged Enter's hold outlives the app: `enter_uncertain` is in workers.json, and the copy that comes back holds the pointer too
  /// (Needs you, never an Enter), and drops it at its deadline.
  @Test func aFlaggedEnterIsStillHeldAfterARelaunch() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.echoBox()
    let shim = try r.faultShim()
    let c = OwedClock()
    let m = r.manager(tmux: shim, readyTimeout: WorkerRig.owedReadyTimeout, now: { c.now })
    try r.fault("Enter", "swallow")
    m.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { m.needsYou()["trip"] == WorkerNotice.enterUncertainKind }, "\(m.needsYou()) \(r.why("trip"))")
    #expect(r.wait(10) { r.fileOnDisk?.threads["trip"]?.enter_uncertain == true }, "not in workers.json")
    r.appGone("crash")
    let back = r.comeBack(clock: c, tmux: shim)
    #expect(r.wait(10) { back.needsYou()["trip"] == WorkerNotice.enterUncertainKind }, "\(back.needsYou())")
    r.ticksPass(5)
    #expect(r.swallowed("Enter") == 1, "entered again after the relaunch: \(r.swallowed("Enter"))")
    c.jump(PointerTyper.claimDeadlineCold + 30)
    #expect(r.wait(10) { r.owed().until == nil }, "not dropped at the deadline: \(r.owed())")
    #expect(r.swallowed("Enter") == 1)
  }
}
