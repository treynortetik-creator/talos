import SwiftUI
import TalosDesktopCore

/// Agent in the Mac's own window: "My agent now" (`MacAgentNow`) and the settings about how it runs. Inside the Talos page those are the
/// page's rows (`MacSettingsBridge`), with the same shared words (`MacSettingKey`).
extension SettingsView {
  var agentTab: some View {
    SettingsPage(title: MacWords.tabAgent, icon: OnboardingFonts.robot()) {
      if model.configured { MacAgentNow(model: model) }
      SettingsCard {
        SettingsKeyRow(key: .startSessionOnLaunch, isOn: bind(\.startSessionOnLaunch))
        SettingsDivider()
        SettingsKeyRow(key: .autoRestart, isOn: bind(\.autoRestart))
        SettingsDivider()
        SettingsKeyRow(
          key: .keepWorking, isOn: keepWorkingBinding, note: model.configured ? keepWorkingLock ?? hostPending ?? "" : "", warns: true,
          locked: keepWorkingLock != nil)
        SettingsDivider()
        problemsRow
        SettingsDivider()
        SettingsKeyRow(key: .replyBanners, isOn: $replyBanners)
        SettingsDivider()
        SettingsKeyRow(key: .openTerminalOnDialog, isOn: bind(\.openTerminalOnDialog), note: windowOnly, locked: model.mainOnSdkNow)
        SettingsDivider()
        SettingsKeyRow(key: .unstickMain, isOn: flips(.unstickMain, \.unstickMain), note: windowOnly, locked: model.mainOnSdkNow)
        SettingsDivider()
        SettingsKeyRow(
          key: .sdkDefault,
          isOn: Binding(
            get: { sdkDefaultOn },
            set: { on in
              guard loaded else { return }
              sdkDefaultOn = on
              model.setSwitch(.sdkDefault, on)
            }), locked: !model.configured)  // before setup there is no desktop.json to hold it
        SettingsDivider()
        ownCheckRow
      }
    }
  }

  private var ownCheckRow: some View {
    let row = MacSettingsBridge.facts(changing: .ownCheck, model: model).map { MacSettingsGate.rows($0) }?.first { $0.key == .ownCheck }
    return SettingsKeyRow(
      key: .ownCheck,
      isOn: Binding(
        get: { row?.value == .on(true) },
        set: { on in if loaded { model.setOwnCheck(on) } }),
      note: model.configured && row?.locked != nil ? MacSettingsText.ownCheckNeeded : "", locked: row?.locked != nil)
  }

  private var windowOnly: String { model.mainOnSdkNow ? MacSettingsText.onlyInAWindow : "" }

  private var hostPending: String? {
    HostChoice.startBlock(saved: cfg.host, runningTmux: model.hostKind == .tmux, tmuxUsable: model.tmuxUsable, onSdk: model.mainOnSdkNow)
  }

  private var keepWorkingLock: String? {
    KeepWorking.lockNote(
      sessionUp: model.sessionIsUp, workersRunning: model.workersRunning, helperAvailable: model.tmuxUsable, onSdk: model.mainOnSdk)
  }

  private var keepWorkingBinding: Binding<Bool> {
    Binding(
      get: { KeepWorking.isOn(choice: cfg.host, tmuxUsable: model.tmuxUsable, onSdk: model.mainOnSdk) },
      set: { on in save { $0.host = KeepWorking.choice(turningOn: on) } })
  }

  private var problemsRow: some View {
    VStack(alignment: .leading, spacing: 6) {
      SettingsRow(title: MacSettingKey.notifyThread.title) {
        Picker(
          MacSettingKey.notifyThread.title,
          selection: Binding<String>(
            get: { cfg.notifyThread ?? "" },
            set: { v in
              let pick = ThreadChoices.stored(v)
              save { $0.notifyThread = pick }
            })
        ) {
          ForEach(ThreadChoices.options(threads, current: cfg.notifyThread)) { o in
            Text(web.hidePrivateDetails && o.value != nil ? "Thread" : o.label).accessibilityLabel(o.label).tag(o.value ?? "")
          }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(width: 170)
        .accessibilityLabel(MacSettingKey.notifyThread.title)
      }
      SettingsCaption(MacSettingKey.notifyThread.line, size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      if !threads.readable, model.configured {
        SettingsCaption(ThreadChoices.note(threads), color: SP.orange, size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      }
    }
  }
}
