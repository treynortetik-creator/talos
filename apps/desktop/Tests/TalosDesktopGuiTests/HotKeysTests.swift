import AppKit
import Carbon.HIToolbox
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosDesktop

/// Real Carbon registration (no Accessibility permission needed). Uses a combination nobody binds. Needs TALOS_GUI_TESTS=1.
@MainActor
@Suite("HotKeys", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct HotKeysTests {
  let a = try! HotkeySpec.parse("ctrl+opt+shift+cmd+f12")
  let b = try! HotkeySpec.parse("ctrl+opt+shift+cmd+f11")

  @Test func registersReplacesAndUnregisters() {
    _ = NSApplication.shared
    let h = HotKeys.shared
    defer { h.unregister() }
    #expect(h.register(a) == .ok)
    #expect(h.current(.compose) == a)
    #expect(h.register(a) == .ok)  // the same combination again is not a conflict with itself
    #expect(h.register(b) == .ok)
    #expect(h.current(.compose) == b)
    h.unregister()
    #expect(h.current(.compose) == nil)
  }

  @Test func aCombinationAnotherRegistrationHoldsReportsTheConflictAndKeepsTheOld() {
    _ = NSApplication.shared
    let h = HotKeys.shared
    defer { h.unregister() }
    #expect(h.register(a) == .ok)
    // A second, independent claim on `b` (as another app would hold it).
    var other: EventHotKeyRef?
    let st = RegisterEventHotKey(b.keyCode, b.modifiers, EventHotKeyID(signature: 0x4F54_4852, id: 9), GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &other)
    #expect(st == noErr)
    defer { if let other { UnregisterEventHotKey(other) } }
    #expect(h.register(b) == .taken)
    #expect(h.current(.compose) == a, "the old hotkey still works after a refused rebind")
  }

  /// A Carbon hot key event as macOS sends it, for one of Talos's ids: no key is pressed.
  private func fire(id: UInt32) {
    var event: EventRef?
    CreateEvent(nil, OSType(kEventClassKeyboard), UInt32(kEventHotKeyPressed), 0, EventAttributes(kEventAttributeNone), &event)
    guard let event else { return }
    var hot = EventHotKeyID(signature: HotKeys.signature, id: id)
    SetEventParameter(
      event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), MemoryLayout<EventHotKeyID>.size, &hot)
    SendEventToEventTarget(event, GetApplicationEventTarget())
    ReleaseEvent(event)
  }

  @Test func bothShortcutsAreHeldTogetherAndEachPressNamesItsOwn() async throws {
    _ = NSApplication.shared
    let h = HotKeys.shared
    let was = h.onPress
    defer {
      h.unregister()
      h.onPress = was
    }
    var pressed: [HotkeySlot] = []
    h.onPress = { pressed.append($0) }
    #expect(h.register(a, slot: .compose) == .ok)
    #expect(h.register(b, slot: .capture) == .ok)
    #expect(h.current(.compose) == a && h.current(.capture) == b && h.all == [a, b])
    fire(id: HotkeySlot.capture.rawValue)
    fire(id: HotkeySlot.compose.rawValue)
    for _ in 0..<500 where pressed.count < 2 { await Task.yield() }
    #expect(pressed == [.capture, .compose])
  }

  @Test func theOtherTalosShortcutIsRefusedAndTheAgentsScreenToolsRefuseBoth() {
    _ = NSApplication.shared
    let was = ScreenHelperHost.talosHotkeys.value
    defer {
      HotKeys.shared.unregister()
      ScreenHelperHost.talosHotkeys.value = was
    }
    var saved: [String] = []
    #expect(HotkeyController.shared.apply(a, persist: nil))
    #expect(HotkeyController.capture.apply(b) { saved.append($0) })
    #expect(!HotkeyController.capture.apply(a) { saved.append($0) })
    #expect(HotkeyController.capture.message.contains("already your Quick message shortcut"))
    #expect(HotkeyController.capture.spec == b && HotKeys.shared.current(.capture) == b && saved == [b.text])
    #expect(!HotkeyController.shared.apply(b, persist: nil))
    #expect(HotkeyController.shared.spec == a)
    #expect(ScreenHelperHost.talosHotkeys.value.count == 2)
  }
}
