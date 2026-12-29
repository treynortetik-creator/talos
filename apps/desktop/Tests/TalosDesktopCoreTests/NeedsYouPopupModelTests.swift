import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

private let idA = "AAAAAAAAAAAAAAAAAAAAAA"

private func item(_ id: String, options: [String] = ["No, exit", "Yes, I trust this folder"]) -> NeedsYouPopupItem {
  let dialog = DialogOffer(
    id: id, kind: .trust, subject: "/Users/alex/Projects/garden", options: options, cursor: 0,
    seen_at: "2026-11-07T10:00:00.000Z", expires_at: "2026-11-07T10:15:00.000Z")
  return NeedsYouPopupItem(thread: "garden", threadName: "Garden", dialog: dialog)
}

@Suite("Popup choices")
struct NeedsYouPopupWordsTests {
  @Test func aLabelWithAHiddenCharacterIsShownMarkedButClickedExactly() {
    let label = "Yes\u{200B}, I trust this folder"
    let b = NeedsYouPopupContent.make(item(idA, options: ["No, exit", label])).buttons
    #expect(b[1].text == "Yes⟦U+200B⟧, I trust this folder")
    #expect(b[1].action == .choose(1, label: label), "what is pressed is the label as read, not as shown")
  }
}

@Suite("Needs-you popup: what is on the screen")
struct NeedsYouPopupScreenTests {
  final class Harness: @unchecked Sendable {
    var offers: [NeedsYouPopupItem] = []
    var quiet: Bool? = false
    var clock: Double = 1000
    var asked: [(thread: String, dialogId: String, action: NeedsYouPopupAction)] = []
    lazy var c = NeedsYouPopupCoordinator(
      offers: { [unowned self] in offers }, quiet: { [unowned self] in quiet }, now: { [unowned self] in clock },
      answer: { [unowned self] thread, id, action, _ in
        asked.append((thread, id, action))
      })
    func ids() -> [String] { c.refresh().map(\.item.dialog.id) }
    /// Past the moment a fresh popup ignores clicks.
    func settle() { clock += NeedsYouPopupCoordinator.clickDelay + 0.1 }
  }

  @Test func noPopupWhileQuietShownOnceQuietEndsAndNilShows() {
    let h = Harness()
    h.offers = [item(idA)]
    h.quiet = true
    #expect(h.ids().isEmpty, "quiet hours stop notifying the owner")
    h.quiet = false
    #expect(h.ids() == [idA], "still offered when the quiet window ends: shown then")
    h.quiet = true
    #expect(h.ids().isEmpty, "a popup on the screen when the window starts goes")
    h.quiet = nil
    #expect(h.ids() == [idA], "bridge not read yet: show")
  }

  @Test func aSecondClickWhileTheFirstIsWorkingAsksNothingMore() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    h.c.click(dialogId: idA, button: 0)
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1 && h.asked.first?.action == .choose(1, label: "Yes, I trust this folder"))
  }

  @Test func aPopupIsRearmedWhenItMovesSoAClickMeantForWhatWasUnderTheCursorIsNotTaken() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.rearm(dialogId: idA)
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.isEmpty, "it moved just now")
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1 && h.asked.first?.action == .choose(1, label: "Yes, I trust this folder"))
  }
}

@Suite("Needs-you popup: what a real click is")
struct PopupRealClickTests {
  private func real(
    _ kind: PopupClickCheck.Kind = .leftMouseUp, age: Double = 0.05, window: Bool = true, bounds: Bool = true, pid: Int64 = 0,
    state: Int64 = PopupClickCheck.hidSystemStateId, inFlight: Bool = false
  ) -> Bool {
    PopupClickCheck.isRealClick(kind: kind, age: age, sameWindow: window, onButton: bounds, sourcePid: pid, sourceStateId: state, eventsOfOursInFlight: inFlight)
  }

  /// A program that posts a click (cliclick, a computer-use tool) makes a real left mouse event on the button; the system stamps it with the
  /// poster's process id, and a source other than the hardware state shows in the state id. Only the mouse or trackpad itself answers.
  @Test func aClickAProgramPostedIsNotTheOwnersClick() {
    #expect(real(pid: 0, state: PopupClickCheck.hidSystemStateId), "the mouse or trackpad")
    #expect(!real(pid: 4242), "posted by another process, even from the hardware state")
    #expect(!real(inFlight: true))
    #expect(!real(state: Int64(CGEventSourceStateID.combinedSessionState.rawValue)), "the combined session state")
    #expect(!real(state: Int64(CGEventSourceStateID.privateState.rawValue)), "a private state")
    #expect(!real(pid: -1, state: -1), "an event with no CGEvent behind it")
    #expect(PopupClickCheck.hidSystemStateId == Int64(CGEventSourceStateID.hidSystemState.rawValue))
  }

  @Test func onlyAFreshLeftMouseEventInThisWindowOnTheButtonIsAClick() {
    #expect(real(.leftMouseUp))
    #expect(real(.leftMouseDown))
    #expect(!real(.other), "a key, a right click, a move, or no event at all")
    #expect(!real(age: 1.0) && !real(age: 5) && !real(age: -5), "a stale event, or one from the future")
    #expect(!real(window: false), "another window")
    #expect(!real(bounds: false), "somewhere else in the window")
  }
}
