import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Needs-you prompts, the Mac popup: the click. `WorkerManager.popupAnswer` is what the popup's button calls; it is the same press path as
/// a verified card answer (arrows, then Enter from the fresh cursor row, the typing guard failing closed, the once-per-dialog rule shared),
/// and it writes `dialog-result.json` as `source: 'mac'` before the dialog can leave workers.json. Real private tmux server and the REAL
/// Claude Code 2.1.319 dialogs drawn by `dialog-real.sh`, as NeedsYouTests does. No window is made here.
final class Got: @unchecked Sendable {
  private let lock = NSLock()
  private var value: PopupAnswerResult?
  /// What workers.json (on disk) and the result file looked like at the moment the answer was reported.
  private(set) var dialogOnDiskAtReport: String?
  private(set) var resultOnDiskAtReport = false
  func set(_ r: PopupAnswerResult, dialogOnDisk: String?, result: Bool) {
    lock.withLock {
      value = r
      dialogOnDiskAtReport = dialogOnDisk
      resultOnDiskAtReport = result
    }
  }
  var result: PopupAnswerResult? { lock.withLock { value } }
}

private let sanFile = "/dialog-result.json"
nonisolated(unsafe) private var lastReport: Got?

@Suite("Needs-you popup: the click", .serialized, .enabled(if: Rig.hasTmux))
struct NeedsYouPopupTests {
  private func make(
    _ dlg: String, _ extra: [String: String] = [:], ackWait: Double = 600, owner: TestOwner? = nil
  ) throws -> (WorkerRig, KeyLog, TestOwner) {
    let keys = KeyLog()
    var env = ["FAKE_DLG": dlg, "FAKE_DLG_KEYLOG": keys.path]
    env.merge(extra) { _, b in b }
    let r = try WorkerRig(scenario: "dialog-real.sh", extraEnv: env)
    r.trackNotices(NoticeLog())
    r.mgr.tune { $0.cardAckWait = ackWait }
    let o = owner ?? TestOwner()
    try r.writeDevices([o.entry()])
    return (r, keys, o)
  }

  private func offered(_ r: WorkerRig) throws -> DialogOffer {
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(15) { r.offer != nil }, "no dialog offered: \(r.why("trip"))")
    let o = try #require(r.offer)
    #expect(r.wait(5) { r.mgr.popupOffers().contains { $0.dialog.id == o.id } }, "the popup was not offered: \(r.mgr.popupOffers())")
    return o
  }

  /// The popup's button: what it asks, and what comes back. Waits for the answer.
  @discardableResult
  private func click(_ r: WorkerRig, _ o: DialogOffer, choice: Int?, id: String? = nil, label: String? = nil, on m: WorkerManager? = nil) -> PopupAnswerResult? {
    let got = Got()
    let sem = DispatchSemaphore(value: 0)
    let mgr = m ?? r.mgr!
    let talosHome = r.talosHome
    let action: NeedsYouPopupAction = choice.map { .choose($0, label: label ?? (o.options.indices.contains($0) ? o.options[$0] : "")) } ?? .open
    mgr.popupAnswer(thread: "trip", dialogId: id ?? o.id, action: action) { res in
      // on the worker queue, right after the answer: no tick can have run since
      let onDisk = FileManager.default.contents(atPath: talosHome + "/workers.json").flatMap { WorkersFile.decode($0) }?.threads["trip"]?.dialog?.id
      got.set(res, dialogOnDisk: onDisk, result: FileManager.default.fileExists(atPath: talosHome + "/workers/trip" + sanFile))
      sem.signal()
    }
    guard sem.wait(timeout: .now() + 30) == .success else { return nil }
    lastReport = got
    return got.result
  }

  /// The pane as the owner sees it now.
  private func screen(_ r: WorkerRig) -> String { r.tmuxCmd(["capture-pane", "-p", "-t", "=t-trip:"]).out }

  private func macResult(_ r: WorkerRig) -> [String: Any]? { r.result }

  // MARK: 1. the click presses the clicked option

  @Test func aClickPressesTheClickedOptionTheResultIsOnDiskFirstAndTheMacSaysSo() throws {
    let (r, keys, _) = try make("trust")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    #expect(click(r, o, choice: 1) == .pressed(choice: 1, label: "Yes, I trust this folder"))
    let report = try #require(lastReport)
    #expect(report.resultOnDiskAtReport, "the result file was not there when the click was reported")
    #expect(report.dialogOnDiskAtReport == o.id, "workers.json already dropped the dialog: \(String(describing: report.dialogOnDiskAtReport))")
    // The click returns once the keys are sent, which can be before the fake tmux has logged them, so wait for the log to catch up.
    _ = r.wait(5) { keys.keys.count >= 2 }
    #expect(keys.keys == ["DOWN", "ENTER"], "arrows and one Enter, nothing else (no digit): \(keys.keys)")
    let res = try #require(macResult(r))
    #expect(Set(res.keys) == ["v", "dialog_id", "source", "outcome", "choice", "label", "at"], "the contract's popup shape, no control_id: \(res)")
    #expect(res["v"] as? Int == 1 && res["source"] as? String == "mac" && res["outcome"] as? String == "pressed" && res["dialog_id"] as? String == o.id)
    #expect(res["choice"] as? Int == 1 && res["label"] as? String == "Yes, I trust this folder", "the label the screen showed")
    #expect(ISOTime.parse(res["at"] as? String ?? "") != nil)
    var st = stat()
    #expect(stat(r.resultPath, &st) == 0 && (st.st_mode & 0o777) == 0o600 && (st.st_mode & S_IFMT) == S_IFREG)
    #expect(r.wait(15) { r.up("trip") }, "the session carries on: \(r.why("trip"))")
    #expect(r.mgr.popupOffers().isEmpty)
    // and it is still there when workers.json does drop the dialog
    #expect(r.wait(15) { (FileManager.default.contents(atPath: r.talosHome + "/workers.json").flatMap { WorkersFile.decode($0) })?.threads["trip"]?.dialog == nil })
    #expect(FileManager.default.fileExists(atPath: r.resultPath))
  }

  // MARK: 2. popup first, then a valid card answer

  @Test func aCardAnswerAfterAPopupClickGetsAlreadyAnsweredAndOnePressIsAllThereIs() throws {
    let (r, keys, owner) = try make("trust")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    r.mgr.tune { $0.dialogSettle = 60 }  // the offer stays up after the Enter: the late answer meets it
    #expect(click(r, o, choice: 1) == .pressed(choice: 1, label: "Yes, I trust this folder"))
    try r.writeAnswer(o, owner: owner, choice: 0, control: "ctl_1")  // a valid, signed tap for the same dialog id
    #expect(r.wait(15) { r.resultControl() == "ctl_1" }, "no result: \(keys.keys)")
    #expect(r.result?["outcome"] as? String == "nothing_pressed" && r.result?["reason"] as? String == "already_answered" && r.result?["source"] as? String == "card", "\(String(describing: r.result))")
    #expect(keys.keys == ["DOWN", "ENTER"], "one press: \(keys.keys)")
  }

  // MARK: 4. the screen changed between show and click

  @Test func aScreenThatChangedBeforeTheClickGetsNoKeyAndNoResult() throws {
    let swap = TestTemp.base + "swap-\(UUID().uuidString.prefix(6))"
    let (r, keys, _) = try make("trust", ["FAKE_DLG_SWAP": swap, "FAKE_DLG_SWAP_TO": "mcp"])
    defer { r.teardown(); keys.remove(); unlink(swap) }
    let o = try offered(r)
    r.mgr.tune { $0.dialogSettle = 60 }  // the offer is not refreshed by the new screen: the click meets it
    let before = screen(r)
    FileManager.default.createFile(atPath: swap, contents: nil)
    #expect(r.wait(15) { screen(r) != before }, "the fake never changed its screen")
    #expect(click(r, o, choice: 1) == .nothing(.screenChanged))
    #expect(keys.keys.isEmpty, "a key was sent: \(keys.keys)")
    #expect(!FileManager.default.fileExists(atPath: r.resultPath), "the schema has no mac nothing_pressed: no file at all")
  }

  // MARK: 6. the typing guard

  @Test func whileTheOwnerIsTypingNothingIsSent() throws {
    let (r, keys, _) = try make("trust")
    defer { r.teardown(); keys.remove() }
    r.mgr.tune { $0.clientQuiet = 60 }
    let o = try offered(r)
    r.mgr.tune { $0.dialogSettle = 60 }
    let client = try r.attachClient()
    defer {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    #expect(click(r, o, choice: 1) == .nothing(.typing), "the owner was typing: its own words, not 'the screen changed'")
    #expect(keys.keys.isEmpty && !FileManager.default.fileExists(atPath: r.resultPath))
  }

  // MARK: 7. login

  @Test func aLoginClickOpensTheInAppSignInTypesNothingAndTheResultIsOpened() throws {
    let (r, keys, _) = try make("login")
    defer { r.teardown(); keys.remove() }
    let spy = OpenSpy()
    r.mgr.openSignIn = { spy.opened($0); return true }
    let o = try offered(r)
    #expect(click(r, o, choice: 0, label: "x") == .nothing(.notOffered), "a sign-in has no rows to choose")
    #expect(keys.keys.isEmpty && spy.all.isEmpty)
    #expect(click(r, o, choice: nil) == .opened)
    #expect(spy.all == ["trip"] && keys.keys.isEmpty)
    let res = try #require(macResult(r))
    #expect(Set(res.keys) == ["v", "dialog_id", "source", "outcome", "at"] && res["outcome"] as? String == "opened" && res["source"] as? String == "mac" && res["dialog_id"] as? String == o.id)
    #expect(try #require(lastReport).resultOnDiskAtReport)
    #expect(r.mgr.popupOffers().isEmpty, "answered: the popup is closed")
  }

  @Test func aLinkedWorkerFolderIsNeitherReadNorWrittenByAClick() throws {
    let (r, keys, _) = try make("trust")
    defer { r.teardown(); keys.remove() }
    let o = try offered(r)
    let elsewhere = r.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    let real = r.talosHome + "/workers/trip"
    try FileManager.default.moveItem(atPath: real, toPath: r.root + "/moved")
    try FileManager.default.createSymbolicLink(atPath: real, withDestinationPath: elsewhere)
    #expect(click(r, o, choice: 1) == .nothing(.notOffered))
    #expect(keys.keys.isEmpty && !FileManager.default.fileExists(atPath: elsewhere + sanFile))
  }
}
