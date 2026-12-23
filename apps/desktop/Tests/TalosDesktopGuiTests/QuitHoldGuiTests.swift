import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop

/// ⌘Q as real key events: what the controller keeps from the menu, and when it quits. The hint is made, never put on screen.
/// Runs only with TALOS_GUI_TESTS=1.
@Suite("Hold Command-Q, the app's side", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct QuitHoldGuiTests {
  private final class Count { var quits = 0 }

  /// The target of a menu's ⌘Q in the test of the whole way through the app.
  private final class MenuQuit: NSObject {
    var picked = 0
    @objc func pick(_ sender: Any?) { picked += 1 }
  }

  private func made(_ choice: QuitShortcut = .hold, center: NotificationCenter = NotificationCenter()) -> (QuitHoldController, Count) {
    _ = NSApplication.shared
    let c = QuitHoldController(center: center), n = Count()
    c.quit = { n.quits += 1 }
    c.alertIsUp = { false }
    c.shortcutIsRecorded = { false }
    c.choice = { choice }
    c.orderFront = { _ in }
    return (c, n)
  }

  private func key(_ type: NSEvent.EventType, _ chars: String = "q", _ flags: NSEvent.ModifierFlags = .command, at: Double, isRepeat: Bool = false) throws -> NSEvent {
    try #require(
      NSEvent.keyEvent(
        with: type, location: .zero, modifierFlags: flags, timestamp: at, windowNumber: 0, context: nil, characters: chars,
        charactersIgnoringModifiers: chars, isARepeat: isRepeat, keyCode: chars == "q" ? 12 : 0))
  }

  /// The app's own monitor, menu and dispatch: without the monitor asking the controller, this ⌘Q reaches the menu.
  @Test func throughTheAppOneCommandQShowsTheHintAndNeverReachesTheMenu() throws {
    let (c, n) = made()
    let target = MenuQuit()
    let menu = NSMenu(title: "Test"), app = NSMenuItem(title: "App", action: nil, keyEquivalent: ""), sub = NSMenu(title: "App")
    let item = NSMenuItem(title: "Quit", action: #selector(MenuQuit.pick(_:)), keyEquivalent: "q")
    item.target = target
    sub.addItem(item)
    app.submenu = sub
    menu.addItem(app)
    let before = NSApp.mainMenu
    NSApp.mainMenu = menu
    let wasOn = SyntheticInputGuard.removeMonitorForTest()
    SyntheticInputGuard.installMonitor(flight: SyntheticInput.Flight(), quitHold: c)
    defer {
      SyntheticInputGuard.removeMonitorForTest()
      if wasOn { SyntheticInputGuard.installMonitor() }
      NSApp.mainMenu = before
    }
    let t = ProcessInfo.processInfo.systemUptime
    let down = try key(.keyDown, at: t)
    NSApp.sendEvent(down)
    #expect(target.picked == 0, "the menu's Quit ran")
    #expect(c.panel?.text == MacWords.quitHoldHint, "the monitor did not ask the controller")
    // ⌘ let go early has to be seen on the same way, or the late release would look like a long hold
    NSApp.sendEvent(try key(.flagsChanged, "", [], at: t + 0.3))
    NSApp.sendEvent(try key(.keyUp, "q", [], at: t + 2))
    #expect(n.quits == 0 && target.picked == 0)
    #expect(menu.performKeyEquivalent(with: down), "test error: this menu would not have taken the key anyway")
    #expect(target.picked == 1)
  }

  @Test func theChoiceInSettingsDecidesWhatCommandQDoes() throws {
    let t = ProcessInfo.processInfo.systemUptime
    let (twice, n) = made(.twice)
    #expect(twice.takes(try key(.keyDown, at: t)))
    #expect(twice.panel?.text == MacWords.quitTwiceHint)
    #expect(twice.takes(try key(.keyDown, at: t + 1.5, isRepeat: true)))
    #expect(!twice.takes(try key(.keyUp, at: t + 3)))
    #expect(n.quits == 0, "a hold quit although the choice is two presses")
    #expect(twice.takes(try key(.keyDown, at: t + 4)))
    #expect(twice.takes(try key(.keyDown, at: t + 4.3)))
    #expect(n.quits == 1)
    let (once, m) = made(.once)
    #expect(!once.takes(try key(.keyDown, at: t)), "the menu must get it")
    #expect(once.panel == nil && m.quits == 0)
    // a change applies at the next press, without a restart
    once.choice = { .hold }
    #expect(once.takes(try key(.keyDown, at: t + 1)))
    #expect(once.panel?.text == MacWords.quitHoldHint)
  }

  @Test func whileAShortcutIsRecordedCommandQIsLeftToTheRecorder() throws {
    let (c, n) = made()
    c.shortcutIsRecorded = QuitHoldController(center: NotificationCenter()).shortcutIsRecorded  // the app's own check
    let was = ShortcutRecording.shared.slot
    defer { ShortcutRecording.shared.slot = was }
    ShortcutRecording.shared.slot = .compose
    let t = ProcessInfo.processInfo.systemUptime
    #expect(!c.takes(try key(.keyDown, at: t)))
    #expect(!c.takes(try key(.keyDown, at: t + 0.2)))
    #expect(c.panel == nil && n.quits == 0)
    ShortcutRecording.shared.slot = nil
    #expect(c.takes(try key(.keyDown, at: t + 1)))
    #expect(c.panel != nil)
  }

}
