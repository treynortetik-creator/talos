import AppKit
import SwiftUI
import TalosDesktopCore

/// General in the Mac's own window: when Talos opens, the Dock, what ⌘Q asks for, keeping the Mac awake, updates and the Talos character.
/// Inside the Talos page these are the page's rows (`MacSettingsBridge`); the words are the same shared ones (`MacSettingKey`).
extension SettingsView {
  var generalTab: some View {
    SettingsPage(title: MacWords.tabGeneral) {
      SettingsCard {
        SettingsKeyRow(
          key: .openAtLogin, isOn: Binding(get: { login.isOn }, set: { login.set($0) }), note: login.message,
          warns: login.message == MacSettingsText.loginPending)
        SettingsDivider()
        SettingsKeyRow(key: .openWindowAtLaunch, isOn: bind(\.openWindowAtLaunch))
        SettingsDivider()
        SettingsKeyRow(
          key: .showInDock,
          isOn: Binding(
            get: { showDock },
            set: {
              showDock = $0
              ActivationPolicyController.shared.refresh()
            }))
        SettingsDivider()
        quitShortcutRow
        let awakeNote = KeepAwake.stateNote(awake.status)
        SettingsKeyRow(key: .keepAwakeOnAC, isOn: flips(.keepAwakeOnAC, \.keepAwakeOnAC), note: awakeNote ?? "", warns: awakeNote != nil)
        SettingsDivider()
        SettingsKeyRow(key: .autoUpdate, isOn: flips(.autoUpdate, \.autoUpdate))
      }
      CompanionCard()
    }
  }

  /// A switch that the phone and the agent may flip too (`DesktopHandoff`).
  func flips(_ key: DesktopHandoff.Key, _ kp: KeyPath<DesktopConfig, Bool>) -> Binding<Bool> {
    Binding(
      get: { cfg[keyPath: kp] },
      set: { on in
        guard loaded else { return }
        model.setSwitch(key, on)
        cfg = model.configNow
      })
  }

  /// What ⌘Q asks for before Talos quits, with the line under it that ends the row (`QuitShortcut`).
  private var quitShortcutRow: some View {
    VStack(alignment: .leading, spacing: 0) {
      SettingsRow(title: MacSettingKey.quitShortcut.title) {
        Picker(MacSettingKey.quitShortcut.title, selection: $quitShortcut) {
          ForEach(QuitShortcut.allCases, id: \.self) { Text(MacSettingsText.quitShortcutChoice($0)).tag($0) }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(width: 170)
        .accessibilityLabel(MacSettingKey.quitShortcut.title)
        .accessibilityIdentifier("quit-shortcut")
      }
      SettingsCaption(MacSettingsText.quitShortcutHelp(quitShortcut), size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      SettingsDivider()
    }
  }
}

/// A switch of the shared list in the Mac's own window: its name, its line, and what this Mac has to say about it now.
struct SettingsKeyRow: View {
  let key: MacSettingKey
  @Binding var isOn: Bool
  var note = ""
  var warns = false
  var locked = false
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      SettingsSwitchRow(title: key.title, isOn: $isOn).disabled(locked)
      let line = note.isEmpty ? key.line : note
      if !line.isEmpty {
        SettingsCaption(line, color: warns ? SP.orange : SP.muted, size: 12).padding(.horizontal, 18).padding(.bottom, 10)
          .accessibilityIdentifier("setting-note-\(key.rawValue)")
      }
    }
  }
}
