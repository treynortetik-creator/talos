import AppKit
import SwiftUI
import TalosDesktopCore

/// General, as this app draws it: when Talos opens, the Dock, what ⌘Q asks for, keeping the Mac awake, updates and the Talos character.
/// Inside the Talos page these are the page's rows (`MacSettingsBridge`); the words are the same shared ones (`MacSettingKey`).
extension SettingsView {
  var generalTab: some View {
    SettingsPage(title: MacWords.tabGeneral) {
      SettingsCard {
        SettingsKeyRow(
          key: .openAtLogin, isOn: Binding(get: { login.isOn }, set: { login.set($0) }), note: login.message,
          warns: login.message == MacSettingsText.loginPending)
        .background(PostedOK())
        SettingsDivider()
        SettingsKeyRow(key: .openWindowAtLaunch, isOn: bind(\.openWindowAtLaunch)).background(PostedOK())
        SettingsDivider()
        SettingsKeyRow(
          key: .showInDock,
          isOn: Binding(
            get: { showDock },
            set: {
              showDock = $0
              ActivationPolicyController.shared.refresh()
            }))
        .background(PostedOK())
        SettingsDivider()
        quitShortcutRow
        awakeRow
        SettingsDivider()
        SettingsKeyRow(key: .autoUpdate, isOn: flips(.autoUpdate, \.autoUpdate)).background(PostedOK())
      }
      CompanionCard()
    }
  }

  private var awakeRow: some View {
    let title = MacSettingKey.keepAwakeOnAC.title
    let selection = Binding(
      get: { cfg.awakeMode },
      set: { mode in
        guard loaded else { return }
        model.setAwakeMode(mode)
        cfg = model.configNow
      })
    return VStack(alignment: .leading, spacing: 0) {
      SettingsRow(title: title) {
        Picker(title, selection: selection) {
          ForEach(DesktopConfig.AwakeMode.allCases, id: \.self) { Text($0.title).tag($0) }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .accessibilityLabel(title)
        .accessibilityIdentifier("keep-awake").background(PostedOK())
      }
      SettingsCaption(cfg.awakeMode.detail + " Turning this on also sets Talos to open when you log in.", size: 12)
        .padding(.horizontal, 18).padding(.bottom, 10)
      if let note = KeepAwake.stateNote(awake.status) {
        SettingsCaption(note, color: SP.orange, size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      }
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
        .accessibilityIdentifier("quit-shortcut").background(PostedOK())
      }
      SettingsCaption(MacSettingsText.quitShortcutHelp(quitShortcut), size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      SettingsDivider()
    }
  }
}

/// A switch of the shared list as this app draws it: its name, its line, and what this Mac has to say about it now.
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

private extension DesktopConfig.AwakeMode {
  var title: String {
    switch self {
    case .pluggedIn: return "Always while plugged in"
    case .working: return "Only while your agent works"
    case .never: return "Never"
    }
  }

  var detail: String {
    switch self {
    case .pluggedIn: return "Your Mac can get messages with the screen off. Closing the lid can still put it to sleep."
    case .working: return "Your Mac stays awake while your agent or one of its scripts works, and for 1 more hour. On battery only above 20%. Closing the lid can still put it to sleep. While it sleeps, messages from your phone wait."
    case .never: return "When your Mac sleeps, messages wait and scheduled work may be skipped."
    }
  }
}
