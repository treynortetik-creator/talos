import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop

@MainActor
final class FakeOwnWindow: OwnWindowPairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  var onServer: ((String?) -> Void)?
  var offers = 0
  var connects: [String] = []
  var cancels = 0
  var askedForYes = false
  func offer() {
    offers += 1
    onServer?("https://talos.example.com")
  }
  func connect(server: String) { connects.append(server) }
  func cancel() { cancels += 1 }
}

/// Connect this Mac starts on the owner's own click and on nothing else.
@Suite("Own window click", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OwnWindowClickGuiTests {
  @Test func onlyARealClickStartsItAndOnlyOnce() async throws {
    let own = FakeOwnWindow()
    let mac = FakeMacPairing()
    var d = OnboardingCoordinator.Deps(pairing: FakePairing())
    d.macPairing = mac
    d.ownWindow = own
    d.thisMacPinned = { false }
    d.provision = { _, _, _ in .ok }
    d.checkSignIn = { .init(claude: nil, env: [:], signedIn: true) }
    d.readFacts = { .fake() }
    d.hasRelay = { true }
    d.home = (TestTemp.base as NSString).appendingPathComponent("talos-own-\(UUID().uuidString.prefix(8))")
    d.readyHold = 0.05
    let co = OnboardingCoordinator(deps: d)
    pressStartWhenLit(co)
    co.send(.getStarted)
    #expect(await pumpUntil(4) { co.flow.step == .thisMac })
    #expect(co.flow.mac == .offer && own.offers == 1 && own.connects.isEmpty && mac.starts == 0)

    let frame = NSRect(x: 0, y: 0, width: 240, height: 80)
    let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let button = NSButton(title: "Connect this Mac", target: nil, action: nil)
    button.frame = NSRect(x: 10, y: 10, width: 200, height: 40)
    window.contentView?.addSubview(button)
    let middle = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)

    co.actions.connectMac(nil, button)  // an Accessibility press or AppleScript: no mouse event
    co.actions.connectMac(try guiMouse(.leftMouseUp, in: window, at: middle, pid: 4242), button)  // a program's click
    #expect(own.connects.isEmpty && co.flow.mac == .offer)

    let real = try guiMouse(.leftMouseUp, in: window, at: middle)
    co.actions.connectMac(real, button)
    co.actions.connectMac(real, button)
    #expect(own.connects == ["https://talos.example.com"] && co.flow.mac == .connecting)
    #expect(mac.starts == 0)
    own.onEvent?(.macNeedsWords)
    #expect(mac.starts == 1 && co.flow.mac == .working && co.flow.macNeedsWords)
    window.close()
  }
}
