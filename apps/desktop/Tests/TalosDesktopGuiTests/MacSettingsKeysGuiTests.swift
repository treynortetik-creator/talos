import AppKit
import SwiftUI
import Testing

@testable import TalosDesktop
@testable import TalosDesktopCore

@Suite("Settings on this Mac: the keyboard", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct MacSettingsKeysGuiTests {
  final class Page: NSView { override var isFlipped: Bool { true } }

  @MainActor final class Stage {
    static let look = MacSettingsLook(mode: .light, name: .talos, textSize: .standard)
    let w = WebNSWindow(contentRect: NSRect(x: 40, y: 40, width: 620, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
    let panel = MacSettingsPanel(), calls = Calls(), model: SupervisorController
    var stops: [NSView] { panel.view.stops }

    init(_ section: MacSettingsSection) async throws {
      let live = #"{"pid":\#(getpid()),"at":\#(Int64(Date().timeIntervalSince1970 * 1000)),"epoch":"e","busy":false}"#
      model = try SdkQuitStopGuiTests().model(sdk: true, live: live, calls: calls)
      let page = Page(frame: NSRect(x: 0, y: 0, width: 620, height: 700)), rect = CGRect(x: 40, y: 60, width: 520, height: 600)
      w.isReleasedWhenClosed = false
      w.contentView = TalosContentView(page: page)
      let part = MacSettingsPart(section: section, rect: TerminalViewRect(x: 40, y: 60, width: 520, height: 600), look: Self.look)
      panel.show(part, row: nil, in: page, frame: rect, tiny: false, model: model)
      #expect(await comesToTheFront(w), "NSApp gives a key to the window in front")
    }

    func end() {
      panel.hide()
      w.orderOut(nil)
      SuperviseAgentHost.shared.resetForTests()
    }
  }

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
    }
    s.panel.view.hold(NSHostingView(rootView: view.background(PressWindowReader(site: .agentNow)).environment(\.settingsLook, Stage.look)))
    try #require(await waitFor { s.stops.count == 1 })
    let button = try #require(s.stops.first)
    for (index, key) in [" ", "\r"].enumerated() {
      s.w.makeFirstResponder(button)
      appHandles(try guiKey(.keyDown, in: s.w, chars: key, code: key == " " ? 49 : 36))
      try #require(await waitFor { pressed.count > index })
    }
    #expect(pressed == ["pill true", "pill true"])
  }
}
