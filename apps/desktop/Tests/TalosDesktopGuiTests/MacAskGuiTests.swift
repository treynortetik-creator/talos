import AppKit
import Testing

@testable import TalosDesktop
@testable import TalosDesktopCore

/// No window here is ever shown, so this runs without TALOS_GUI_TESTS too.
@Suite("Settings: the box and posted events", .guiExclusive) @MainActor struct MacAskGuiTests {
  typealias Spot = TalosContentViewTests.Spot
  static let front = MacAskRules.Window(signedIn: true, key: true, visible: true, minimised: false, sheetOrModal: false, pageSheet: false, coverUp: false)

  @Test func theWindowWithoutAServerTakesAPostedEventOnAMarkedControlOnly() throws {
    _ = NSApplication.shared
    let w = LocalOwnerWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
    let part = MacSettingsPartView(takesPress: { true }), marked = Spot(), unmarked = Spot(), chat = Spot(), mark = PostedOK.Mark()
    w.isReleasedWhenClosed = false
    (part.frame, chat.frame) = (NSRect(x: 0, y: 0, width: 200, height: 200), NSRect(x: 200, y: 0, width: 100, height: 200))
    (mark.frame, marked.frame, unmarked.frame) = (NSRect(x: 10, y: 10, width: 80, height: 30), NSRect(x: 10, y: 10, width: 80, height: 30), NSRect(x: 100, y: 10, width: 80, height: 30))
    for v in [mark, marked, unmarked] { part.addSubview(v) }
    for v in [chat, part] { w.contentView?.addSubview(v) }
    func posted(_ e: NSEvent) -> Bool { SyntheticInputGuard.admit(e, flight: SyntheticInput.Flight()) }
    for (x, taken) in [(50.0, true), (140, false), (250, false)] {
      #expect(try posted(guiMouse(.leftMouseDown, in: w, at: NSPoint(x: x, y: 25), pid: 4242)) == taken, "a click at \(x)")
    }
    for (view, press, move) in [(marked, true, true), (unmarked, false, true), (chat, false, false)] {
      #expect(w.makeFirstResponder(view))
      #expect(try posted(guiKey(.keyDown, in: w, pid: 4242)) == press && posted(guiKey(.keyDown, in: w, chars: "\t", code: 48, pid: 4242)) == move)
    }
    // a marked control that was scrolled out of sight takes nothing
    let scroll = NSClipView(frame: NSRect(x: 0, y: 100, width: 100, height: 40)), page = NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 400))
    let far = Spot(frame: NSRect(x: 10, y: 200, width: 80, height: 30)), farMark = PostedOK.Mark(frame: NSRect(x: 10, y: 200, width: 80, height: 30))
    (scroll.documentView, page.subviews) = (page, [farMark, far])
    part.addSubview(scroll)
    #expect(w.makeFirstResponder(far))
    #expect(try !posted(guiKey(.keyDown, in: w, pid: 4242)))
    part.removeFromSuperview()
    #expect(try !posted(guiKey(.keyDown, in: w, chars: "\t", code: 48, pid: 4242)) && !w.isVisible, "no part, nothing taken")
  }

  @Test func aSwitchReadsItsEvent() throws {
    _ = NSApplication.shared
    let w = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false), flight = SyntheticInput.Flight()
    let ours = try guiMouse(.leftMouseUp, in: w, pid: 4242, token: 7), posted = try guiMouse(.leftMouseUp, in: w, pid: 4242), real = try guiMouse(.leftMouseUp, in: w)
    func tool(_ e: NSEvent?) -> Bool { SyntheticInputGuard.isScreenTool(e, flight: flight) }
    #expect(tool(ours) && !tool(posted) && !tool(real) && !tool(nil))
    _ = flight.begin()
    #expect(tool(real) && tool(nil))
  }

  @Test func aRowThatWasClickedIsRememberedForOneLookAndAMoment() {
    let w = WebNSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
    var (now, front) = (10.0, true)
    w.setActivationClockForTest { now }
    w.setActivationKeyForTest { front }
    func asked(_ later: Double = 0, _ key: MacSettingKey = .ownCheck) -> Bool {
      w.askedFor(.ownCheck)
      now += later
      return w.takeAsked(key)
    }
    #expect(asked() && !w.takeAsked(.ownCheck) && !asked(3) && !asked(0, .autoUpdate))
    front = false
    #expect(!asked())
  }

  @Test func theBoxAnswersOnceToAPressThatCountsOrAKeyThatTabReached() throws {
    _ = NSApplication.shared
    let w = WebNSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
    let page = Spot(), content = TalosContentView(page: page), box = MacAskPanel.shared, overlays = MacOverlays()
    (w.isReleasedWhenClosed, w.contentView) = (false, content)
    w.makeFirstResponder(page)
    var now = 100.0, answers: [Bool] = []
    (box.now, box.flight, SyntheticInputGuard.currentEvent) = ({ now }, SyntheticInput.Flight(), { try? guiKey(.keyDown, in: w, code: 49) })
    defer { (box.now, box.flight, SyntheticInputGuard.currentEvent) = (Monotonic.now, SyntheticInput.flight, { NSApp?.currentEvent }) }
    func passes(_ code: UInt16, held: Bool = true) throws -> Bool { SyntheticInputGuard.passes(try guiKey(.keyDown, in: w, code: code, held: held)) }
    func up(after: Double = 100) -> Bool {
      now += after  // by default past any pause and the box's own minute
      return box.ask(MacAskWords.restart, over: content, overlays: overlays, fromPage: false, look: nil, window: { Self.front }) { answers.append($0) }
    }
    func key(_ code: UInt16) throws { #expect(try box.refusesKey(guiKey(.keyDown, in: w, code: code))) }

    #expect(up() && !up(after: 0) && overlays.isShown && w.firstResponder === box.view && !w.makeFirstResponder(page))
    let posted = try guiMouse(.leftMouseDown, in: w, pid: 4242, token: 7)
    #expect(!SyntheticInputGuard.admit(posted, flight: box.flight), "nothing the screen tool posts reaches it")
    box.press(true)
    now += 1
    _ = box.flight.begin()  // while the screen tool is posting, no event gets in and no button is pressed
    #expect(try !SyntheticInputGuard.admit(guiKey(.keyDown, in: w), flight: box.flight))
    box.press(true)
    box.flight.end()
    try key(36)
    try key(49)
    #expect(box.isShown && answers.isEmpty, "not in the first moment, and no button without Tab")
    for _ in 0..<2 { try key(48) }
    box.view.keyDown(with: try guiKey(.keyDown, in: w))  // AppKit itself presses nothing on Return
    #expect(box.isShown && answers.isEmpty)
    try key(49)  // and held: its repeats go nowhere, another key's and a fresh press of it do
    #expect(try !box.isShown && !overlays.isShown && answers == [true] && w.firstResponder === page && !passes(49) && passes(36) && passes(49, held: false) && passes(49))
    let field = NSTextField(string: "abc")
    content.lay(field)
    func onField() -> Bool { (w.firstResponder as? NSTextView)?.delegate === field }
    #expect(w.makeFirstResponder(field) && up())
    try key(53)
    #expect(onField() && (w.firstResponder as? NSText)?.selectedRange.location == 3 && up(), "after Cancel, the cursor at the end")
    box.ended(.navigated)
    #expect(!box.isShown && answers == [true, false, false] && onField() && up())
    field.removeFromSuperview()
    box.end()  // as its minute does
    #expect(w.firstResponder === w, "the field is gone: nothing, never the page")
    #expect(SyntheticInputGuard.admit(posted, flight: box.flight), "the box is gone")
  }

  @Test func theCoverAndAPageThatWasAskedForEndTheBoxAsANoAndOnlyTheTopOneHasTheKeys() throws {
    _ = NSApplication.shared
    let w = WebNSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
    let web = WebController(), cover = SettingsCover(web: web), content = TalosContentView(page: NSView()), box = MacAskPanel.shared
    (w.isReleasedWhenClosed, w.contentView) = (false, content)
    var now = 10000.0, answers: [Bool] = []
    (box.now, SyntheticInputGuard.currentEvent) = ({ now }, { try? guiKey(.keyDown, in: w) })  // as Return closes the cover
    defer { (box.now, SyntheticInputGuard.currentEvent) = (Monotonic.now, { NSApp?.currentEvent }) }
    func up() -> Bool {
      now += 1000
      return box.ask(MacAskWords.restart, over: content, overlays: web.overlays, fromPage: false, look: nil, window: { Self.front }) { answers.append($0) }
    }
    let escape = try guiKey(.keyDown, in: w, code: 53)
    #expect(up())
    let above = MacAskPanel()  // a second box stands for anything of the app's that lies over the first
    #expect(above.ask(MacAskWords.restart, over: content, overlays: web.overlays, fromPage: false, look: nil, window: { Self.front }) { _ in })
    now += 1
    box.press(true)
    #expect(!box.refusesKey(escape) && web.overlays.refusesKey(escape) && !above.isShown && box.isShown, "what lies above has the keys")
    cover.lay(in: w)
    #expect(!box.isShown && answers == [false] && cover.isShown && w.firstResponder === cover.box)
    #expect(try SyntheticInputGuard.passes(guiKey(.keyDown, in: w)) && web.overlays.refusesKey(escape) && !cover.isShown && !SyntheticInputGuard.passes(guiKey(.keyDown, in: w, held: true)), "the cover took the key")
    #expect(w.firstResponder === content.page)
    #expect(up())
    web.sendWhenReady(.navigate(path: "/"), reveal: false)
    #expect(!box.isShown && answers == [false, false])
  }
}
