import AppKit
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop

/// The window is never shown, so this runs without TALOS_GUI_TESTS too.
@Suite("The Talos window: the page and what stands beside it", .guiExclusive, .scratchWorld) @MainActor struct TalosContentViewTests {
  final class Spot: NSView {
    override var acceptsFirstResponder: Bool { true }
    override func keyDown(with event: NSEvent) {}
  }

  @Test func onlyAPressOnThePageCountsAsOneAndAPartKeepsItsPlace() throws {
    _ = NSApplication.shared
    let w = WebNSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
    let page = Spot(), host = TalosContentView(page: page), part = MacSettingsPartView(takesPress: { true }), inPart = Spot(), beside = Spot()
    var now = 100.0, stamps = 0
    (w.isReleasedWhenClosed, w.contentView, w.stamp) = (false, host, { _, _, _, _ in stamps += 1 })
    w.setActivationClockForTest { now }
    w.setActivationKeyForTest { true }
    (part.frame, beside.frame) = (NSRect(x: 0, y: 60, width: 100, height: 100), NSRect(x: 100, y: 60, width: 100, height: 100))
    part.hold(inPart)
    for v in [part, beside] { host.lay(v) }
    for (view, at, counts, stamped) in [(page, NSPoint(x: 50, y: 40), true, 2), (inPart, NSPoint(x: 50, y: 190), false, 0), (beside, NSPoint(x: 150, y: 190), false, 0)] {
      (now, stamps) = (now + 10, 0)
      for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { w.sendEvent(try guiMouse(type, in: w, at: at)) }
      #expect(w.takeHumanActivation() == counts && stamps == stamped, "a click at \(at)")
      #expect(w.makeFirstResponder(view))
      w.sendEvent(try guiKey(.keyDown, in: w))
      #expect(w.takeHumanActivation() == counts && stamps == stamped * 3 / 2, "Return at \(at)")
    }
    (page.nextKeyView, _) = (inPart, w.makeFirstResponder(page))
    w.selectKeyView(following: page)
    #expect(w.firstResponder === page, "AppKit's own way round ends at the page")
    w.setContentSize(NSSize(width: 260, height: 400))
    #expect(host.frame.height - part.convert(part.bounds, to: nil).maxY == 60 && page.frame == host.bounds, "60 from the top, as before")
    let fresh = Spot()
    host.page = fresh
    #expect(host.subviews == [fresh, part, beside] && fresh.frame == host.bounds && w.firstResponder === fresh && !w.isVisible)
  }

  @Test func settingsOverTheWindowStaysAndNoWindowLeavesUnderItsSheet() async throws {
    _ = NSApplication.shared
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root))
    let m = SupervisorController(store: MemoryStore(), socket: guiTestSocket), address = "https://relay.example.com/typed"
    let web = WebController(), cover = SettingsCover(web: web)
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 500), styleMask: [.titled], backing: .buffered, defer: false)
    (w.isReleasedWhenClosed, w.contentView) = (false, TalosContentView(page: Spot()))
    var sheet = true, ran = 0
    cover.hasSheet = { _ in sheet }
    cover.open(.setup, model: m, in: w)
    await pump(0.2)
    m.typed.drafts.relay = address
    for (tab, least) in [(SettingsNavigator.Tab.general, 17), (.permissions, 12), (.accounts, 11), (.agent, 13), (.setup, 14)] {  // Tab reaches the head, the list, each switch
      SettingsNavigator.shared.selected = tab
      await pump(0.2)
      var seen: [NSView] = []
      while cover.box.goRound(try guiKey(.keyDown, in: w, chars: "\t", code: 48)), let at = cover.box.stop, !seen.contains(at) { seen.append(at) }
      #expect(seen.count >= least, "\(tab) \(seen.count)")
    }
    #expect(m.typed.drafts.relay == address && m.configNow.relayUrl == DesktopConfig.defaults.relayUrl, "typed, kept, not saved")
    let before = m.configNow
    w.makeFirstResponder(cover.box.stops.first { $0.bounds.width == 44 })  // a switch
    w.sendEvent(try guiKey(.keyDown, in: w, chars: " ", code: 49))
    #expect(m.configNow != before, "pressed, and once")
    for why in [OverlayEnd.navigated, .died, .signedOut, .lostKey, .serverChanged] { web.overlays.end(why) }
    #expect(cover.isShown && web.overlays.isShown && !w.isVisible)
    cover.whenFree(w) { ran += 1 }
    NotificationCenter.default.post(name: NSWindow.didEndSheetNotification, object: w)
    for _ in 0..<5 { await Task.yield() }
    #expect(ran == 0, "a sheet is still open")
    sheet = false
    NotificationCenter.default.post(name: NSWindow.didEndSheetNotification, object: w)
    #expect(await pumpUntil(3) { ran == 1 })
    #expect(w.makeFirstResponder(cover.box.stops.first { $0 is NSTextField }))
    web.overlays.end(.hidden)  // by itself, with a text box in use: the keyboard goes nowhere
    #expect(!cover.isShown && !web.overlays.isShown && w.firstResponder === w, "closing the window is the person's own way out")
    // the part of the page: it stays under its sheet and is laid again once that is gone
    let part = web.macPanel.view, was = SettingsCover.shared.hasSheet
    defer { SettingsCover.shared.hasSheet = was }
    SettingsCover.shared.hasSheet = { _ in sheet }
    (w.contentView as? TalosContentView)?.lay(part)
    sheet = true
    web.applyMacSettings()
    #expect(web.macPanel.isShown, "its sheet is open")
    sheet = false
    NotificationCenter.default.post(name: NSWindow.didEndSheetNotification, object: w)
    #expect(await pumpUntil(3) { !web.macPanel.isShown })
  }
}
