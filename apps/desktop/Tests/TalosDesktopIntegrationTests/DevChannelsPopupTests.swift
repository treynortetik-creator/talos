import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// Main's development-channels warning on the Mac's own Needs-you popup. The bridge is Main's child, so while Main sits on the warning no
/// bridge runs and no card is posted: the popup is the way. A real click on "I am using this for local development" seals the launch (the
/// key is made if there is none); "Exit" stores nothing and leaves Main stopped; a pane Enter still seals nothing. The phone gets one plain
/// line per start from the Mac itself (`talos-app post`), which needs no bridge. Auto-accept is off where the dialog must stay on screen
/// (`launchConfirmed: false`).
final class NoWorkers: NeedsYouPopupSource, @unchecked Sendable {
  private let lock = NSLock()
  private var asked: [String] = []
  var threads: [String] { lock.withLock { asked } }
  func popupOffers() -> [NeedsYouPopupItem] { [] }
  func popupAnswer(thread: String, dialogId: String, action: NeedsYouPopupAction, completion: @escaping @Sendable (PopupAnswerResult) -> Void) {
    lock.withLock { asked.append(thread) }
    completion(.nothing(.notOffered))
  }
}

private final class Answer: @unchecked Sendable {
  private let lock = NSLock()
  private var value: PopupAnswerResult?
  func set(_ r: PopupAnswerResult) { lock.withLock { value = r } }
  var result: PopupAnswerResult? { lock.withLock { value } }
}

extension Rig {
  var mainPopup: NeedsYouPopupItem? { sup.mainPopupItem() }

  /// The popup's button, as the controller wires it: through the source. Waits for the answer.
  @discardableResult
  func popupClick(_ item: NeedsYouPopupItem, choice: Int, id: String? = nil, label: String? = nil, workers: NeedsYouPopupSource = NoWorkers()) -> PopupAnswerResult? {
    let source = MainAndWorkersPopupSource(workers: workers, main: sup)
    let got = Answer()
    let sem = DispatchSemaphore(value: 0)
    let text = label ?? (item.dialog.options.indices.contains(choice) ? item.dialog.options[choice] : "")
    source.popupAnswer(thread: item.thread, dialogId: id ?? item.dialog.id, action: .choose(choice, label: text)) {
      got.set($0)
      sem.signal()
    }
    guard sem.wait(timeout: .now() + 30) == .success else { return nil }
    return got.result
  }

  func waitForPopup(_ cap: Double = 30) -> NeedsYouPopupItem? { poll(cap) { sup.tickNow(); return mainPopup } }
  var sealed: Bool {
    let c = config
    return LaunchSeal.isConfirmed(c, fingerprint: c.launchFingerprint(resolvedClaude: c.claudePath), parts: c.launchParts(resolvedClaude: c.claudePath), trust: trust)
  }
}

private func keyed(_ keys: KeyLog) -> [String: String] { ["FAKE_DLG_KEYLOG": keys.path] }

@Suite("Main's dev-channels warning on the Mac popup", .serialized)
struct DevChannelsPopupTests {
  /// Accept by a real click: the key goes after a fresh look at the screen (a second click presses nothing), the launch is sealed,
  /// and the next start is automatic.
  @Test func aClickOnAcceptSealsTheLaunchAndTheNextStartIsAutomatic() throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.direct, scenario: "dev-dialog-keys.sh", env: keyed(keys), launchConfirmed: false)
    defer { r.teardown() }
    r.start()
    let item = try #require(r.waitForPopup(), "no popup item: audit \(r.audit)")
    #expect(item.thread == Supervisor.mainPopupThread && item.threadName == "Main")
    #expect(item.dialog.options == ["I am using this for local development", "Exit"])
    #expect(!r.sealed)
    let res = r.popupClick(item, choice: 0)
    #expect(res == .pressed(choice: 0, label: "I am using this for local development"), "\(String(describing: res)) audit \(r.audit)")
    let second = r.popupClick(item, choice: 0)
    if case .nothing? = second {} else { Issue.record("a second click pressed: \(String(describing: second))") }
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    #expect(keys.presses == ["ENTER"], "\(keys.keys)")
    #expect(r.sealed && r.trust.hasKey, "the click sealed the launch")
    r.sup.restartCold()
    #expect(r.wait(60) { r.sup.tickNow(); return r.starts.count == 2 && isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.autoConfirms == 1, "the second start was answered by the app: \(r.audit)")
    #expect(keys.presses == ["ENTER", "ENTER"], "\(keys.keys)")
  }

  /// Nothing seals from a call that is not the popup's click on Accept: another dialog id, a label that is not the row, the login "open"
  /// action. (A press of the button without a mouse event is stopped in the view: NeedsYouPopupGuiTests.)
  @Test func aCallThatIsNotAClickOnTheOfferedAcceptSealsNothing() throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.direct, scenario: "dev-dialog-keys.sh", env: keyed(keys), launchConfirmed: false)
    defer { r.teardown() }
    r.start()
    let item = try #require(r.waitForPopup(), "audit: \(r.audit)")
    #expect(r.popupClick(item, choice: 0, id: "ZZZZZZZZZZZZZZZZZZZZZZ") == .nothing(.notOffered))
    #expect(r.popupClick(item, choice: 0, label: "Exit") == .nothing(.screenChanged))
    #expect(r.popupClick(item, choice: 7) == .nothing(.screenChanged))
    let source = MainAndWorkersPopupSource(workers: NoWorkers(), main: r.sup)
    let sem = DispatchSemaphore(value: 0)
    let got = Answer()
    source.popupAnswer(thread: Supervisor.mainPopupThread, dialogId: item.dialog.id, action: .open) { got.set($0); sem.signal() }
    _ = sem.wait(timeout: .now() + 10)
    #expect(got.result == .nothing(.notOffered))
    #expect(keys.presses.isEmpty && !r.sealed && r.config.confirmedLaunch == nil, "\(keys.keys)")
    #expect(r.mainPopup?.dialog.id == item.dialog.id, "the offer still stands")
  }

  /// Exit by a click: Down, then Enter on "Exit"; nothing stored; Main stays stopped.
  @Test func aClickOnExitStoresNothingAndMainStaysStopped() throws {
    let keys = KeyLog()
    defer { keys.remove() }
    let r = try Rig(.direct, scenario: "dev-dialog-keys.sh", env: keyed(keys), launchConfirmed: false)
    defer { r.teardown() }
    r.start()
    let item = try #require(r.waitForPopup(), "audit: \(r.audit)")
    let res = r.popupClick(item, choice: 1)
    #expect(res == .pressed(choice: 1, label: "Exit"), "\(String(describing: res)) audit \(r.audit)")
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) }, "\(r.phase()), audit: \(r.audit)")
    for _ in 0..<10 {
      usleep(150_000)
      r.sup.tickNow()
    }
    #expect(r.phase() == .stopped(.user) && r.starts.count == 1, "\(r.starts)")
    #expect(keys.presses == ["DOWN", "ENTER"], "\(keys.keys)")
    #expect(r.config.confirmedLaunch == nil && r.config.confirmedLaunchMac == nil && !r.sealed)
  }
}
