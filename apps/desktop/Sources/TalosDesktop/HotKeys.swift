import AppKit
import Carbon.HIToolbox
import Foundation
import TalosDesktopCore

/// A system-wide hotkey through Carbon `RegisterEventHotKey`: it needs no Accessibility permission (DESKTOP-SPEC 6.3).
@MainActor
final class HotKeys {
  static let shared = HotKeys()

  enum Outcome: Equatable {
    case ok
    /// Another app already owns it.
    case taken
    case failed(Int32)
  }

  var onPress: ((HotkeySlot) -> Void)?
  private var refs: [HotkeySlot: EventHotKeyRef] = [:]
  // Two tables, not one of pairs: with `held[slot]?.spec` over a table of pairs, a debug build (Swift 6.4) read a value back
  // for an empty table (`HotKeysTests.registersReplacesAndUnregisters`).
  private var specs: [HotkeySlot: HotkeySpec] = [:]
  private var handlerInstalled = false

  func current(_ slot: HotkeySlot) -> HotkeySpec? { specs[slot] }
  var all: [HotkeySpec] { HotkeySlot.allCases.compactMap { specs[$0] } }

  private func installHandlerOnce() {
    guard !handlerInstalled else { return }
    handlerInstalled = true
    var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(
      GetApplicationEventTarget(),
      { _, event, _ in
        var id = EventHotKeyID()
        let status = GetEventParameter(
          event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
          MemoryLayout<EventHotKeyID>.size, nil, &id)
        guard status == noErr, id.signature == HotKeys.signature, let slot = HotkeySlot(rawValue: id.id) else {
          return OSStatus(eventNotHandledErr)
        }
        DispatchQueue.main.async { HotKeys.shared.onPress?(slot) }
        return noErr
      }, 1, &spec, nil, nil)
  }

  nonisolated static let signature = OSType(0x54_4C_53_48)  // 'TLSH'

  /// Registers `spec` for `slot`, replacing that slot's current one only if the new one is accepted: a refused rebind leaves
  /// the old hotkey working.
  @discardableResult
  func register(_ spec: HotkeySpec, slot: HotkeySlot = .compose) -> Outcome {
    if spec == specs[slot] { return .ok }
    installHandlerOnce()
    var newRef: EventHotKeyRef?
    let id = EventHotKeyID(signature: Self.signature, id: slot.rawValue)
    // Exclusive: with option 0 Carbon reports a clash only inside this process (measured with two processes). Exclusive
    // makes a combination another app holds exclusively come back as -9878. A holder using plain options stays invisible.
    let status = RegisterEventHotKey(spec.keyCode, spec.modifiers, id, GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &newRef)
    if status == OSStatus(eventHotKeyExistsErr) { return .taken }
    guard status == noErr, let newRef else { return .failed(status) }
    if let old = refs[slot] { UnregisterEventHotKey(old) }
    refs[slot] = newRef
    specs[slot] = spec
    return .ok
  }

  func unregister() {
    for ref in refs.values { UnregisterEventHotKey(ref) }
    refs = [:]
    specs = [:]
  }
}

/// One of Talos's global shortcuts as the owner configured it (`desktop.json` `hotkeys`): registers it at launch, rebinds it
/// from the settings view, and tells the owner when the combination is already taken. `shared` is the quick message
/// (default ctrl+opt+space), `capture` the screenshot (default ctrl+opt+cmd+s).
@MainActor
final class HotkeyController: ObservableObject {
  static let shared = HotkeyController(
    slot: .compose, fallback: "ctrl+opt+space", preSetupKey: PreSetup.hotkeyKey)
  static let capture = HotkeyController(
    slot: .capture, fallback: DesktopConfig.Hotkeys.defaultCapture, preSetupKey: PreSetup.captureHotkeyKey)

  let slot: HotkeySlot
  let fallback: String
  /// Where a change is held before setup makes `desktop.json`.
  let preSetupKey: String

  @Published private(set) var spec: HotkeySpec?
  @Published private(set) var message = ""

  private init(slot: HotkeySlot, fallback: String, preSetupKey: String) {
    self.slot = slot
    self.fallback = fallback
    self.preSetupKey = preSetupKey
  }

  /// What a press of each shortcut does.
  static func perform(_ slot: HotkeySlot) {
    if ShortcutRecording.shared.takes(HotKeys.shared.current(slot)) { return }
    switch slot {
    case .compose: QuickCompose.shared.toggle()
    case .capture: CaptureCoordinator.shared.press()
    }
  }

  func bootstrap(configured: String) {
    HotKeys.shared.onPress = { HotkeyController.perform($0) }
    let wanted = (try? HotkeySpec.parse(configured)) ?? (try? HotkeySpec.parse(fallback))
    guard let wanted else { return }
    apply(wanted, persist: nil)
  }

  /// Rebinds; returns true when the new combination is active. A refused one leaves the old hotkey working.
  @discardableResult
  func apply(_ s: HotkeySpec, persist: ((String) -> Void)?) -> Bool {
    let kept = spec == nil ? "" : " Your previous shortcut still works."
    let others = HotkeySlot.allCases.filter { $0 != slot }.compactMap { o in HotKeys.shared.current(o).map { (o, $0) } }
    if let line = HotkeyClash.line(s, others: others, keepsOld: spec != nil) {
      message = line
      return false
    }
    if let sys = SystemHotkeys.holder(of: s) {
      message = "\(s.display) is a macOS shortcut (\(sys)).\(kept)"
      return false
    }
    switch HotKeys.shared.register(s, slot: slot) {
    case .ok:
      spec = s
      // an agent never presses Talos's own hotkeys through the screen tools
      ScreenHelperHost.talosHotkeys.value = HotKeys.shared.all.map {
        ScreenKeyGuard.combo(carbonKey: $0.keyCode, carbonModifiers: $0.modifiers)
      }
      message = "Active: \(s.display)"
      persist?(s.text)
      return true
    case .taken:
      message = "\(s.display) is already held by another app.\(kept)"
      return false
    case .failed(let st):
      PlainFailure.log("shortcut", "RegisterEventHotKey \(s.display): \(st)")
      message = "\(s.display) can\u{2019}t be used. Try another.\(kept)"
      return false
    }
  }
}

extension NSEvent.ModifierFlags {
  /// Carbon modifier bits (what `RegisterEventHotKey` takes) from an AppKit event.
  var carbon: UInt32 {
    var m: UInt32 = 0
    if contains(.command) { m |= HotkeySpec.cmd }
    if contains(.shift) { m |= HotkeySpec.shift }
    if contains(.option) { m |= HotkeySpec.opt }
    if contains(.control) { m |= HotkeySpec.ctrl }
    return m
  }
}

/// The enabled shortcuts in macOS's own table (`CopySymbolicHotKeys`: Mission Control, Spotlight, screenshots ...).
enum SystemHotkeys {
  static func holder(of s: HotkeySpec) -> String? {
    var arr: Unmanaged<CFArray>?
    guard CopySymbolicHotKeys(&arr) == noErr, let list = arr?.takeRetainedValue() as? [[String: Any]] else { return nil }
    for e in list {
      guard (e[kHISymbolicHotKeyEnabled as String] as? Bool) == true,
        let code = (e[kHISymbolicHotKeyCode as String] as? NSNumber)?.uint32Value,
        let mods = (e[kHISymbolicHotKeyModifiers as String] as? NSNumber)?.uint32Value
      else { continue }
      if code == s.keyCode, (mods & (HotkeySpec.cmd | HotkeySpec.shift | HotkeySpec.opt | HotkeySpec.ctrl)) == s.modifiers {
        return "an enabled system shortcut"
      }
    }
    return nil
  }
}
