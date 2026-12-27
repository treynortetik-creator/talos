import AppKit
import SwiftUI
import Testing

@testable import TalosDesktop
@testable import TalosDesktopCore

/// The part of Settings this app draws inside the Talos page, in the real Talos window with the keys a person presses. Before macOS 26 SwiftUI's
/// own buttons could not be reached at all, which a look at the code does not show.
@Suite("Settings on this Mac: the keyboard", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct MacSettingsKeysGuiTests {
  final class Page: NSView { override var isFlipped: Bool { true } }

  @MainActor final class Stage {
    static let look = MacSettingsLook(mode: .light, name: .talos, textSize: .standard)
    let w = WebNSWindow(contentRect: NSRect(x: 40, y: 40, width: 620, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
    let panel = MacSettingsPanel(), calls = Calls(), model: SupervisorController
    var left = 0
    var stops: [NSView] { panel.view.stops }

    init(_ section: MacSettingsSection) async throws {
      let live = #"{"pid":\#(getpid()),"at":\#(Int64(Date().timeIntervalSince1970 * 1000)),"epoch":"e","busy":false}"#
      model = try SdkQuitStopGuiTests().model(sdk: true, live: live, calls: calls)
      let page = Page(frame: NSRect(x: 0, y: 0, width: 620, height: 700)), rect = CGRect(x: 40, y: 60, width: 520, height: 600)
      w.isReleasedWhenClosed = false
      w.contentView = page
      w.tabbed = { [weak self] in self?.panel.tab($0) == true }
      panel.onLeave = { [weak self] _ in self?.left += 1 }
      let part = MacSettingsPart(section: section, rect: TerminalViewRect(x: 40, y: 60, width: 520, height: 600), look: Self.look)
      panel.show(part, row: nil, in: page, frame: rect, tiny: false, model: model)
      #expect(await comesToTheFront(w), "NSApp gives a key to the window in front")
      await drawn()
    }
    func drawn() async { try? await Task.sleep(for: .milliseconds(500)) }  // timing-ok: SwiftUI draws the part
    func tab(back: Bool = false) throws -> NSEvent {
      let cg = try #require(guiKey(.keyDown, in: w, chars: back ? "\u{19}" : "\t", code: 48).cgEvent)
      if back { cg.flags = .maskShift }
      return try #require(NSEvent(cgEvent: cg))
    }
    /// Space or Return, handled the way the app does; how many controls there are after it.
    func press(_ chars: String) async throws -> Int {
      appHandles(try guiKey(.keyDown, in: w, chars: chars, code: chars == " " ? 49 : 36))
      await drawn()
      return stops.count
    }
    /// From outside the part to outside again: where the keyboard stood each time.
    func walk(back: Bool = false) throws -> [ObjectIdentifier] {
      var at: [ObjectIdentifier] = []
      panel.enter(try tab(back: back))
      while left == 0, at.count < 60, let v = panel.view.stop {
        at.append(ObjectIdentifier(v))
        w.sendEvent(try tab(back: back))
      }
      #expect(left == 1, "Tab leads out again, after \(at.count)")
      left = 0
      return at
    }
    func end() {
      panel.hide()
      w.orderOut(nil)
      SuperviseAgentHost.shared.resetForTests()
    }
  }

  /// How many controls each part has that can be used in this state, counted on its picture.
  @Test(arguments: [(MacSettingsSection.agentNow, 1), (.accounts, 4), (.permissions, 7), (.setup, 19)])
  func everyControlOneSeesIsReachedOnceInOrderAndBack(_ section: MacSettingsSection, _ controls: Int) async throws {
    let s = try await Stage(section), there = try s.walk()
    defer { s.end() }
    #expect(there.count == controls && Set(there).count == controls, "\(there.count)")
    #expect(try s.walk(back: true) == there.reversed())
  }

  @Test func aSecondPressOnStopTakesItBackAndStopMyAgentStopsOnce() async throws {
    let s = try await Stage(.agentNow)
    defer { s.end() }
    func ended() -> Int { s.calls.list.filter { $0.contains("stop") }.count }
    s.panel.enter(try s.tab())
    #expect(try await s.press(" ") == 2, "the question has a button of its own")
    #expect(try await s.press(" ") == 1 && ended() == 0)
    #expect(try await s.press(" ") == 2)
    s.w.sendEvent(try s.tab())
    _ = try await s.press("\r")
    #expect(await waitFor { !SuperviseAgentHost.shared.stopping } && ended() == 1)
  }

  /// One key, one press, and it proves itself as the person's own; a button that is off takes no keyboard. "Details" opens and closes.
  @Test func spaceAndReturnPressOnceWithTheProof() async throws {
    let s = try await Stage(.agentNow)
    defer { s.end() }
    var pressed: [String] = []
    func press(_ n: String) {
      SuperviseAgentHost.shared.notePress(site: .agentNow)
      pressed.append("\(n) \(SuperviseAgentHost.shared.takeOwnerPress())")
    }
    let view = VStack {
      Button("pill") { press("pill") }.buttonStyle(SettingsPillStyle())
      Button("off") { press("off") }.buttonStyle(SettingsPillStyle()).disabled(true)
      Button("link") { press("link") }.buttonStyle(SettingsLinkStyle())
      Toggle("switch", isOn: Binding(get: { false }, set: { _ in press("switch") })).toggleStyle(SettingsSwitchStyle())
      SettingsDetails(title: "Details") { Button("in it") {}.buttonStyle(SettingsPillStyle()) }
    }
    s.panel.view.hold(NSHostingView(rootView: view.background(PressWindowReader(site: .agentNow)).environment(\.settingsLook, Stage.look)))
    await s.drawn()
    #expect(s.stops.count == 4)
    for (i, v) in s.stops.enumerated() {
      s.w.makeFirstResponder(v)
      #expect(try await s.press(" ") == (i == 3 ? 5 : 4))
      #expect(try await s.press("\r") == 4)
    }
    #expect(pressed == ["pill", "link", "switch"].flatMap { ["\($0) true", "\($0) true"] })
  }
}
