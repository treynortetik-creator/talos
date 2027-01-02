import AppKit
import SwiftUI
import TalosDesktopCore

/// Which card is waiting for keys: one at a time.
@MainActor
final class ShortcutRecording: ObservableObject {
  static let shared = ShortcutRecording()
  @Published var slot: HotkeySlot?
  /// What the waiting card does with the keys.
  var take: ((HotkeySpec) -> Void)?

  /// macOS hands a press of one of Talos's own shortcuts to that shortcut, never to a window. While a card waits and Talos is in
  /// front, the press is for the card. True: it took the keys.
  func takes(_ pressed: HotkeySpec?) -> Bool {
    guard slot != nil, NSApp.isActive, let pressed, let take else { return false }
    take(pressed)
    return true
  }
}

/// One global shortcut in Setup, and how to change it (press Change shortcut, then the new keys): the one that opens the little message box
/// from any app, or the one that puts a part of the screen in a thread's message box.
struct ShortcutCard: View {
  @ObservedObject var model: SupervisorController
  let row: MacSettingsNativeRow
  @ObservedObject var hot: HotkeyController
  /// Writes the new shortcut into desktop.json.
  let save: (String) -> Void
  @ObservedObject private var active = ShortcutRecording.shared
  @State private var monitor: Any?
  @State private var note = ""

  private var recording: Bool { active.slot == hot.slot }

  var body: some View {
    SettingsMacRow(row) { EmptyView() } below: { controls }
      .onChange(of: active.slot) { if !recording { removeMonitor() } }
      .onDisappear { stop() }
  }

  /// The keys, the way to change them, and what is wrong with them.
  @ViewBuilder private var controls: some View {
    HStack(spacing: 4) {
      ForEach(Array(keys.enumerated()), id: \.offset) { _, k in
        Text(k).settingsFont(15).foregroundStyle(SP.ink)
          .padding(.horizontal, 10).padding(.vertical, 6)
          .background(RoundedRectangle(cornerRadius: 8).fill(SP.cream))
          .overlay(RoundedRectangle(cornerRadius: 8).stroke(SP.line, lineWidth: 1))
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(row.title): \(hot.spec?.display ?? MacWords.shortcutNotSet)")
    HStack(spacing: 12) {
      Button(recording ? "Press the new keys\u{2026} (Esc cancels)" : (hot.spec == nil ? MacWords.setShortcut : MacWords.changeShortcut)) { recording ? stop() : start() }
        .buttonStyle(SettingsLinkStyle(size: 14))
        .accessibilityLabel(recording ? "Press the new keys for \(row.title). Escape cancels." : "\(hot.spec == nil ? MacWords.setShortcut : MacWords.changeShortcut) for \(row.title)").background(PostedOK())
      Button("Reset") { rebind(hot.fallback) }.buttonStyle(SettingsLinkStyle())
        .accessibilityLabel("Reset shortcut for \(row.title)").background(PostedOK())
    }
    if let line = shown {
      SettingsCaption(line, color: SP.orange, size: 12)
    }
  }

  /// The shortcut as one key cap each ("⌃", "⌥", "Space").
  private var keys: [String] {
    guard let d = hot.spec?.display, !d.isEmpty else { return [MacWords.shortcutNotSet] }
    var caps: [String] = []
    var rest = ""
    for ch in d {
      if "\u{2303}\u{2325}\u{21E7}\u{2318}".contains(ch) { caps.append(String(ch)) } else { rest.append(ch) }
    }
    if !rest.isEmpty { caps.append(rest) }
    return caps
  }

  /// A problem line: the note from a refused key press, or the controller's own line unless it only says the shortcut is active.
  private var shown: String? {
    if !note.isEmpty { return note }
    let m = hot.message
    return (m.isEmpty || m.hasPrefix("Active:")) ? nil : m
  }

  private func start() {
    active.slot = hot.slot
    note = ""
    removeMonitor()
    active.take = { s in
      stop()
      rebind(s.text)
    }
    monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
      if e.keyCode == 53 { stop(); return nil }  // Esc
      if MacSettingsPanel.tabsBack(e) != nil {
        stop()
        return e
      }
      guard let s = HotkeySpec.from(keyCode: UInt32(e.keyCode), carbonModifiers: e.modifierFlags.carbon) else {
        note = "That combination can't be used. Use two modifiers, for example \u{2303}\u{2325}."
        return nil
      }
      active.take?(s)
      return nil
    }
  }

  private func stop() {
    if recording {
      active.slot = nil
      active.take = nil
    }
    removeMonitor()
  }

  private func removeMonitor() {
    if let m = monitor { NSEvent.removeMonitor(m) }
    monitor = nil
  }

  private func rebind(_ text: String) {
    guard let s = try? HotkeySpec.parse(text) else { return }
    note = ""
    hot.apply(s) { saved in
      // Before setup there is no desktop.json, and writing one would make the next launch start an agent: keep the shortcut
      // in the app's own defaults until the config exists.
      if model.configured {
        // one field, as an edit on the supervisor's queue: a read, change and replace here would write over a settings change
        // that is still on its way there
        save(saved)
      } else {
        UserDefaults.standard.set(saved, forKey: hot.preSetupKey)
      }
    }
  }
}
