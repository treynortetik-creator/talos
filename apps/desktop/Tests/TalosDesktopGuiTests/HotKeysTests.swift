import AppKit
import Carbon.HIToolbox
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosDesktop

@MainActor
@Suite("HotKeys", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct HotKeysTests {
  let a = try! HotkeySpec.parse("ctrl+opt+shift+cmd+f12")
  let b = try! HotkeySpec.parse("ctrl+opt+shift+cmd+f11")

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
    #expect(HotkeyController.capture.spec == b && HotKeys.shared.current(.capture) == b && saved == [b.text])
    #expect(!HotkeyController.shared.apply(b, persist: nil))
    #expect(HotkeyController.shared.spec == a)
    #expect(ScreenHelperHost.talosHotkeys.value.count == 2)
  }
}
