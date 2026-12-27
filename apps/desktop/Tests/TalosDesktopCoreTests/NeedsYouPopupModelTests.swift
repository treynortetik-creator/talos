import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

/// Needs-you prompts, the Mac popup: what it says, when it is on the screen and what a click asks for. All pure: no window, no tmux.
private func offer(
  _ id: String, kind: DialogReader.Kind = .trust, subject: String? = "/Users/alex/Projects/garden",
  options: [String]? = nil, seen: String = "2026-11-07T10:00:00.000Z"
) -> DialogOffer {
  let opts = options ?? (kind == .trust ? ["No, exit", "Yes, I trust this folder"] : kind == .login ? [] : kind == .bypass ? ["No, exit", "Yes, I accept"] : kind == .devChannels ? ["I am using this for local development", "Exit"] : ["Use this MCP server", "Use this and all future MCP servers in this project", "Continue without using this MCP server"])
  return DialogOffer(id: id, kind: kind, subject: subject, options: opts, cursor: kind == .login ? nil : 0, seen_at: seen, expires_at: "2026-11-07T10:15:00.000Z")
}

private func item(_ id: String, thread: String = "garden", name: String = "Garden", kind: DialogReader.Kind = .trust, subject: String? = "/Users/alex/Projects/garden", options: [String]? = nil, seen: String = "2026-11-07T10:00:00.000Z") -> NeedsYouPopupItem {
  NeedsYouPopupItem(thread: thread, threadName: name, dialog: offer(id, kind: kind, subject: subject, options: options, seen: seen))
}

private let idA = "AAAAAAAAAAAAAAAAAAAAAA", idB = "BBBBBBBBBBBBBBBBBBBBBB", idC = "CCCCCCCCCCCCCCCCCCCCCC", idD = "DDDDDDDDDDDDDDDDDDDDDD"

@Suite("Needs-you popup: words")
struct NeedsYouPopupWordsTests {
  // MARK: hidden characters (the card's dialogVisibleText)

  /// The table shared with the TypeScript `dialogVisibleText` (fixtures/needs-you/visible-text.json): the port cannot drift from the card's rule.
  @Test func theHiddenCharacterRuleIsTheCardsOnTheSharedTable() throws {
    let o = try A2Fixtures.object("visible-text")
    let cases = try #require(o["cases"] as? [[String: String]])
    #expect(cases.count >= 20)
    for c in cases {
      let input = try #require(c["input"]), expected = try #require(c["expected"])
      #expect(DialogVisibleText.show(input) == expected, "\(c["name"] ?? "?"): \(input.unicodeScalars.map { String($0.value, radix: 16) })")
    }
  }

  // MARK: what it says, per kind

  @Test func theLoginPopupHasNoSubjectAndOneButtonThatStartsTheSignInInTheApp() {
    let c = NeedsYouPopupContent.make(item(idA, kind: .login, subject: nil))
    #expect(c.subject == nil)
    #expect(c.buttons == [NeedsYouPopupButton(text: "Sign in to Claude again", action: .open)])
  }

  /// The phone and web card and the Mac popup say ONE thing: the table in packages/protocol (`DIALOG_WORDING`), committed as
  /// fixtures/needs-you/wording.json and written by the protocol tests.
  struct Wording {
    var title: [String: String]
    var sentence: [String: String]
    var footer: [String: String]
    var devChannels: [String: String]
    var phone: [String: String]
    var titleNamed: [String: String] = [:]
    var threadDevChannels = ""
  }
  static func wording() throws -> Wording {
    let o = try A2Fixtures.object("wording")
    func dict(_ k: String) throws -> [String: String] { try #require(o[k] as? [String: String]) }
    return Wording(title: try dict("title"), sentence: try dict("sentence"), footer: try dict("footer"), devChannels: try dict("devChannels"), phone: (o["phone"] as? [String: String]) ?? [:], titleNamed: (o["titleNamed"] as? [String: String]) ?? [:], threadDevChannels: (o["sentenceThreadDevChannels"] as? String) ?? "")
  }
  func wording() throws -> Wording { try Self.wording() }

  @Test(arguments: [DialogReader.Kind.trust, .mcpConsent, .login, .devChannels, .bypass, .genericSelect])
  func thePopupSaysExactlyWhatTheSharedWordingTableSays(kind: DialogReader.Kind) throws {
    let w = try wording()
    // Main's development-channels warning is Main's own popup (its thread is the one `Supervisor.mainPopupThread` names)
    let c = NeedsYouPopupContent.make(
      item(idA, thread: kind == .devChannels ? NeedsYouPopupContent.mainThreadId : "garden", kind: kind, subject: kind == .login || kind == .bypass ? nil : kind == .devChannels ? "server:talos-app" : "x"))
    let title = kind == .mcpConsent ? w.titleNamed["mcp_consent"]?.replacingOccurrences(of: "{server}", with: "x") : w.title[kind.rawValue]
    #expect(c.title == title?.replacingOccurrences(of: "{thread}", with: "Garden"), "\(kind)")
    #expect(c.sentence == w.sentence[kind.rawValue]?.replacingOccurrences(of: "{thread}", with: "Garden"), "\(kind)")
    #expect(c.footer == (kind == .devChannels ? w.footer["popupMainHere"] : w.footer["popup"]), "\(kind)")
    #expect(NeedsYouPopupContent.footerMain == w.footer["popupMain"] && NeedsYouPopupContent.footer == w.footer["popup"])
    #expect(!c.title.lowercased().contains("log in") && !c.sentence.lowercased().contains("log in"))
  }

  /// The dev-channels popup says what the card says: the table's sentence, the channel Talos did not add, the changed start command and what changed.
  @Test func theDevChannelsPopupCarriesTheCardsExtraLines() throws {
    let w = try wording()
    func popup(_ subject: String?, _ changed: [String]?) -> NeedsYouPopupContent {
      NeedsYouPopupContent.make(
        NeedsYouPopupItem(
          thread: NeedsYouPopupContent.mainThreadId, threadName: "General",
          dialog: DialogOffer(
            id: idA, kind: .devChannels, subject: subject, options: ["I am using this for local development", "Exit"], cursor: 0,
            launch_changed: changed, seen_at: "2026-11-07T10:00:00.000Z", expires_at: "2026-11-07T10:15:00.000Z")))
    }
    let base = w.sentence["dev_channels"] ?? ""
    #expect(popup("server:talos-app", nil).sentence == base)
    #expect(popup(nil, nil).sentence == base)
    #expect(popup("server:talos-app, server:odd", nil).sentence == base + " " + (w.devChannels["alsoLoads"] ?? "").replacingOccurrences(of: "{channels}", with: "server:odd"))
    #expect(popup("server:talos-app", []).sentence == base + " " + (w.devChannels["launchUnconfirmed"] ?? ""))
    let lc = popup("server:talos-app", ["program", "env"]).sentence
    #expect(lc == base + " " + (w.devChannels["launchChanged"] ?? "") + " " + (w.devChannels["launchChangedWhat"] ?? "").replacingOccurrences(of: "{what}", with: "program, env"))
  }

  /// The bypass disclaimer: the owner's words as the heading, the screen's two rows as the buttons in screen order, no subject box.
  @Test func theBypassPopupAsksInPlainWordsAndHasTheScreensTwoRows() throws {
    let c = NeedsYouPopupContent.make(item(idA, kind: .bypass, subject: nil))
    #expect(c.subject == nil)
    #expect(c.buttons.map(\.text) == ["No, exit", "Yes, I accept"])
    #expect(c.buttons.map(\.action) == [.choose(0, label: "No, exit"), .choose(1, label: "Yes, I accept")])
  }

  @Test func anMcpServerNameIsShownWithItsHiddenCharactersMarkedAndCutInTheHeading() {
    #expect(NeedsYouPopupContent.make(item(idA, kind: .mcpConsent, subject: "a\u{202E}b")).title == "Use a⟦U+202E⟧b?")
    let long = NeedsYouPopupContent.make(item(idA, kind: .mcpConsent, subject: String(repeating: "x", count: 200))).title
    #expect(long == "Use " + String(repeating: "x", count: 60) + "\u{2026}?")
  }

  @Test func aSubjectAndAThreadNameAreShownWithTheirHiddenCharactersMarked() {
    let c = NeedsYouPopupContent.make(item(idA, name: "Gar\u{200B}den", subject: "/Users/alex/pro\u{202E}jects"))
    #expect(c.header == "Talos · Gar⟦U+200B⟧den needs you")
    #expect(c.subject == "/Users/alex/pro⟦U+202E⟧jects")
    #expect(c.sentence.hasPrefix("Gar⟦U+200B⟧den's session"))
  }

  // MARK: buttons

  @Test func theButtonsAreTheOptionsInScreenOrderNoneDroppedOrEdited() {
    let trust = NeedsYouPopupContent.make(item(idA)).buttons
    #expect(trust.map(\.text) == ["No, exit", "Yes, I trust this folder"])
    #expect(trust.map(\.action) == [.choose(0, label: "No, exit"), .choose(1, label: "Yes, I trust this folder")])
    let mcp = NeedsYouPopupContent.make(item(idA, kind: .mcpConsent, subject: "harmless")).buttons
    #expect(mcp.count == 3)
    #expect(mcp.map(\.text) == ["Use this connected tool", "Use this and all future connected tools in this project", "Continue without using this connected tool"])
    #expect(mcp.map(\.action) == [
      .choose(0, label: "Use this MCP server"), .choose(1, label: "Use this and all future MCP servers in this project"),
      .choose(2, label: "Continue without using this MCP server"),
    ])
  }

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
    var finish: [(PopupAnswerResult) -> Void] = []
    lazy var c = NeedsYouPopupCoordinator(
      offers: { [unowned self] in offers }, quiet: { [unowned self] in quiet }, now: { [unowned self] in clock },
      answer: { [unowned self] thread, id, action, done in
        asked.append((thread, id, action))
        finish.append(done)
      })
    func ids() -> [String] { c.refresh().map(\.item.dialog.id) }
    /// Past the moment a fresh popup ignores clicks.
    func settle() { clock += NeedsYouPopupCoordinator.clickDelay + 0.1 }
  }

  /// The owner's name for the agent, in the question and after a click that pressed nothing; a thread keeps its own.
  @Test(arguments: [("Juniper", "Talos · Juniper needs you"), ("Talos", "Talos needs you")])
  func theAgentsOwnQuestionCarriesItsName(_ agent: String, _ header: String) {
    var failed: ((PopupAnswerResult) -> Void)?, clock = 0.0
    let main = NeedsYouPopupItem(thread: NeedsYouPopupContent.mainThreadId, threadName: "Main", dialog: offer(idA), first: true), offers = [main, item(idB)]
    let c = NeedsYouPopupCoordinator(offers: { offers }, quiet: { false }, now: { clock }, mainName: { agent }, answer: { failed = $3 })
    #expect(c.refresh().map(\.content.header) == [header, "Talos · Garden needs you"])
    clock = 1
    c.click(dialogId: idA, button: 0)
    failed?(.nothing(.typing))
    #expect(c.refresh().first?.phase == .failed("You were typing in \(agent)'s session, so Talos left it alone."))
  }

  @Test func severalDialogsAreSeveralPopupsAtMostThreeTheRestWait() {
    let h = Harness()
    h.offers = [item(idD, thread: "d", seen: "2026-11-07T10:00:04.000Z"), item(idB, thread: "b", seen: "2026-11-07T10:00:02.000Z"), item(idA, thread: "a", seen: "2026-11-07T10:00:01.000Z"), item(idC, thread: "c", seen: "2026-11-07T10:00:03.000Z")]
    #expect(h.ids() == [idA, idB, idC], "oldest first, three at most")
    h.offers.removeAll { $0.dialog.id == idB }  // one is answered elsewhere: the one that waited comes
    #expect(h.ids() == [idA, idC, idD])
  }

  // MARK: quiet hours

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

  // MARK: closing

  @Test func thePopupClosesWhenTheDialogIsNoLongerOffered() {
    let h = Harness()
    h.offers = [item(idA)]
    #expect(h.ids() == [idA])
    h.offers = []
    #expect(h.ids().isEmpty)
  }

  @Test func hidingPressesNothingAndAsksNobody() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.hide(dialogId: idA)
    #expect(h.ids().isEmpty && h.asked.isEmpty)
  }

  // MARK: the click

  @Test func aClickAsksForExactlyTheButtonClicked() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1)
    #expect(h.asked.first?.thread == "garden" && h.asked.first?.dialogId == idA && h.asked.first?.action == .choose(1, label: "Yes, I trust this folder"))
    #expect(h.c.refresh().first?.phase == .working)
  }

  @Test func aClickInTheFirstMomentIsIgnoredSoAPopupAppearingUnderTheCursorIsNotAnswered() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.clock += NeedsYouPopupCoordinator.clickDelay - 0.1
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.isEmpty && h.c.refresh().first?.phase == .asking)
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1)
  }

  @Test func aSecondClickWhileTheFirstIsWorkingAsksNothingMore() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    h.c.click(dialogId: idA, button: 0)
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1)
  }

  @Test func aClickOnAPopupThatIsNotOnTheScreenOrAButtonThatIsNotThereAsksNothing() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.click(dialogId: idB, button: 0)
    h.c.click(dialogId: idA, button: 2)
    h.c.click(dialogId: idA, button: -1)
    #expect(h.asked.isEmpty)
    h.quiet = true  // not on the screen now
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.isEmpty, "a popup that is not shown cannot be clicked")
  }

  @Test func whenNothingWasPressedThePopupSaysSoForAFewSecondsThenAsksAgainWithAFreshDelay() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    h.finish[0](.nothing(.screenChanged))
    let words = "Nothing pressed: Garden's screen changed, so Talos left it alone. A new popup comes if it still needs you."
    #expect(h.c.refresh().first?.phase == .failed(words))
    h.clock += NeedsYouPopupCoordinator.failureShown - 1
    #expect(h.c.refresh().first?.phase == .failed(words), "still there a moment before")
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1, "no click while it only says so")
    h.clock += 2
    // the same dialog id is still offered: it is a question again, and its first moment starts over
    #expect(h.c.refresh().first?.phase == .asking)
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1, "a click in the fresh first moment is ignored")
    h.settle()
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 2)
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
    #expect(h.asked.count == 1)
  }

  /// Usable height 689 and a popup of 306 put the middle on a half point. macOS moves the window off it, which looked like a move at every
  /// tick, so no click ever counted.
  @Test func aPopupMacOSRoundsIsNotTakenForOneThatMovesAndARealMoveStillBlocks() {
    let h = Harness()
    h.offers = [item(idA)]
    let size = CGSize(width: 380, height: 306)
    var area = CGRect(x: 0, y: 54, width: 1440, height: 689)
    var at = CGPoint.zero
    func tick(offset: CGFloat = 0) {
      _ = h.c.refresh()
      var target = NeedsYouPlacement.origins(panels: [(isMain: true, size: size)], area: area)[0]
      #expect(target.x == target.x.rounded() && target.y == target.y.rounded(), "whole points")
      target.y += offset
      let moved = NeedsYouPlacement.move(from: at, to: target) {
        at = CGPoint(x: $0.x.rounded(.down), y: $0.y.rounded(.down))  // what macOS does
        return at
      }
      if moved { h.c.rearm(dialogId: idA) }
    }
    tick(offset: 0.5)
    h.settle()
    tick(offset: 0.5)  // a screen that rounds even so: the window stands where it stood
    area.size.height = 789  // the Dock got smaller: a real move
    tick()
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.isEmpty, "it moved just now")
    h.settle()
    tick()
    tick(offset: 0.5)
    h.c.click(dialogId: idA, button: 1)
    #expect(h.asked.count == 1, "two ticks without a move: the click counts")
  }

  @Test func whenAnotherDeviceWonThePopupNamesIt() {
    let h = Harness()
    h.offers = [item(idA)]
    _ = h.c.refresh()
    h.settle()
    h.c.click(dialogId: idA, button: 0)
    h.finish[0](.nothing(.alreadyAnswered(by: "Ada's iPhone")))
    #expect(h.c.refresh().first?.phase == .failed("Already answered on Ada's iPhone"))
  }

}

@Suite("Needs-you popup: the files")
struct NeedsYouPopupFilesTests {

  @Test func theCardFileSaysWhoAnsweredOnlyForThisDialogAndOnlyWhenAnswered() throws {
    let dir = try DialogFilesTests.tmp()
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/dialog-card.json"
    try A2Fixtures.data("dialog-card-answered").write(to: URL(fileURLWithPath: path))
    #expect(DialogCardAck.answered(path: path, dialogId: "k3Xv9QpT2mLw8ZrNa5HdBe") == "Alex's iPhone")
    #expect(DialogCardAck.answered(path: path, dialogId: "Aq5Lm8ZtRx3Cv9PkNa2HdB") == nil, "another dialog")
    try A2Fixtures.data("dialog-card").write(to: URL(fileURLWithPath: path))
    #expect(DialogCardAck.answered(path: path, dialogId: "k3Xv9QpT2mLw8ZrNa5HdBe") == nil, "waiting: nobody yet")
    #expect(DialogCardAck.answered(path: dir + "/none.json", dialogId: "k3Xv9QpT2mLw8ZrNa5HdBe") == nil)
  }
}

@Suite("Needs-you popup: what a real click is")
struct PopupRealClickTests {
  private func real(
    _ kind: PopupClickCheck.Kind = .leftMouseUp, age: Double = 0.05, window: Bool = true, bounds: Bool = true, pid: Int64 = 0,
    state: Int64 = PopupClickCheck.hidSystemStateId
  ) -> Bool {
    PopupClickCheck.isRealClick(kind: kind, age: age, sameWindow: window, onButton: bounds, sourcePid: pid, sourceStateId: state)
  }

  /// A program that posts a click (cliclick, a computer-use tool) makes a real left mouse event on the button; the system stamps it with the
  /// poster's process id, and a source other than the hardware state shows in the state id. Only the mouse or trackpad itself answers.
  @Test func aClickAProgramPostedIsNotTheOwnersClick() {
    #expect(real(pid: 0, state: PopupClickCheck.hidSystemStateId), "the mouse or trackpad")
    #expect(!real(pid: 4242), "posted by another process, even from the hardware state")
    #expect(!real(pid: 1), "any non-zero process id")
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
