import AppKit
import SwiftUI
import TalosDesktopCore

/// Mac settings, General (mock "Settings: General"): when Talos opens, the Dock, what ⌘Q asks for, keeping the Mac awake, updates, the
/// Companion and the Quick message and Screenshot shortcuts. Opening the Talos window at launch is in Advanced.
extension SettingsView {
  var generalTab: some View {
    SettingsPage(title: MacWords.tabGeneral) {
      SettingsCard {
        SettingsSwitchRow(title: "Open Talos when I log in", isOn: Binding(get: { login.isOn }, set: { login.set($0) }))
        if !login.message.isEmpty {
          SettingsCaption(login.message, color: login.message == MacSettingsText.loginPending ? SP.orange : SP.muted, size: 12)
            .padding(.horizontal, 18).padding(.bottom, 10)
        }
        SettingsDivider()
        SettingsSwitchRow(
          title: "Show Talos in the Dock",
          isOn: Binding(
            get: { showDock },
            set: {
              showDock = $0
              ActivationPolicyController.shared.refresh()
            }))
        SettingsDivider()
        quitShortcutRow
        SettingsSwitchRow(
          title: KeepAwake.title(battery: SystemPower.hasBattery),
          isOn: Binding(
            get: { cfg.keepAwakeOnAC },
            set: { on in
              guard loaded else { return }
              model.setSwitch(.keepAwakeOnAC, on)
              cfg = model.configNow
            }))
        let awakeNote = KeepAwake.stateNote(awake.status)
        SettingsCaption(awakeNote ?? KeepAwake.scope(battery: SystemPower.hasBattery), color: awakeNote == nil ? SP.muted : SP.orange, size: 12)
          .padding(.horizontal, 18).padding(.bottom, 10)
        SettingsDivider()
        SettingsSwitchRow(
          title: MacSettingsText.autoUpdateTitle,
          isOn: Binding(
            get: { cfg.autoUpdate },
            set: { on in
              guard loaded else { return }
              model.setSwitch(.autoUpdate, on)
              cfg = model.configNow
            }))
      }
      SettingsCard {
        SettingsRow(title: VoiceSettingsPage.title) {
          Button("Open") { VoiceSettingsRouter.open(model: model) { openWindow(id: $0) } }
            .buttonStyle(SettingsPillStyle())
            .accessibilityIdentifier("voice-settings-open")
        }
        SettingsCaption(VoiceSettingsPage.caption, size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      }
      SettingsSection(title: "Help & about") {
        SettingsCard {
          FlowButtons {
            Button("Talos Help") { HelpRouter.open(model: model) { openWindow(id: $0) } }
              .accessibilityIdentifier("help-open")
            Button("About Talos") {
              openWindow(id: "about")
              NSApp.activate(ignoringOtherApps: true)
            }
            .accessibilityIdentifier("about-open")
            Button(updates.menuDot ? "\u{25CF} " + updates.menuTitle : "Check for Updates\u{2026}") { updates.menuChoice() }
              .accessibilityIdentifier("check-updates")
          }
          .padding(.horizontal, 18).padding(.vertical, 12)
        }
      }
      HStack(alignment: .top, spacing: 18) {
        CompanionCard().frame(maxWidth: .infinity)
        VStack(spacing: 18) {
          QuickMessageCard(model: model)
          ScreenshotCard(model: model)
        }
      }
      SettingsCaption(versionFooter).accessibilityIdentifier("version-footer")
    }
  }

  /// What ⌘Q asks for before Talos quits, with the line under it that ends the row (`QuitShortcut`).
  private var quitShortcutRow: some View {
    VStack(alignment: .leading, spacing: 0) {
      SettingsRow(title: MacSettingsText.quitShortcutTitle) {
        Picker(MacSettingsText.quitShortcutTitle, selection: $quitShortcut) {
          ForEach(QuitShortcut.allCases, id: \.self) { Text(MacSettingsText.quitShortcutChoice($0)).tag($0) }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(width: 170)
        .accessibilityLabel(MacSettingsText.quitShortcutTitle)
        .accessibilityIdentifier("quit-shortcut")
      }
      SettingsCaption(MacSettingsText.quitShortcutHelp(quitShortcut), size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      SettingsDivider()
    }
  }

  /// "Talos 0.1.9 · up to date": the version, and what the last update check said once there is one.
  var versionFooter: String {
    let base = "Talos \(WebController.version)"
    let said = AboutCopy.headline(updates.status)
    return said.isEmpty ? base : base + " \u{00B7} " + said
  }
}
