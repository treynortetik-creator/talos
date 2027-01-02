import SwiftUI
import TalosDesktopCore

/// Settings → Permissions: the switch "Let my agent use any app", then "Apps my agent may use": the apps the owner let agents see and drive on this Mac (screen helper
/// lane 3), each with Remove. Adding happens only from the owner's card on the phone; this section only shows and takes away.
struct ScreenAllowedAppsSection: View {
  @ObservedObject var model: SupervisorController
  @State private var list: ScreenAllowedAppsModel?
  @State private var tick = 0
  @State private var switchError: String?

  /// What the switch shows: on only when the screen tools take it as on.
  private var anyApp: Bool { model.configNow.screenAnyApp && ScreenHelperHost.shared.store?.anyAppOff != true }

  private func setAnyApp(_ on: Bool) {
    let failed = ScreenHelperHost.shared.store?.setAnyAppOff(!on)
    switchError = on ? failed.map(ScreenAllowedAppsModel.turnOnFailed) : nil
    if switchError == nil { model.saveSetting { $0.screenAnyApp = on } }
    tick += 1
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      let _ = tick
      SettingsSwitchRow(
        title: ScreenAllowedAppsModel.anyAppTitle,
        isOn: Binding(get: { anyApp }, set: { if !SyntheticInputGuard.isScreenTool() { setAnyApp($0) } }), size: 14
      )
      .accessibilityIdentifier("screen-any-app").background(PostedOK())
      .settingsRow(.screenAnyApp)
      if let switchError { SettingsCaption(switchError, color: SP.orange, size: 12) }
      SettingsCaption(ScreenAllowedAppsModel.anyAppHelp, size: 12)
      SettingsDivider()
      HStack {
        Text(ScreenAllowedAppsModel.title).settingsFont(alone: .headline, page: 15)
        Spacer()
        Button("Refresh list") {
          load()
          tick += 1
        }
        .buttonStyle(SettingsLinkStyle()).background(PostedOK())
      }
      .settingsRow(.allowedApps)
      if anyApp {
        Text(ScreenAllowedAppsModel.listNotNeeded).settingsFont(alone: .caption, page: 12).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("screen-list-not-needed")
      }
      if let e = ScreenAllowedAppsModel.explainerText(anyApp: anyApp) {
        Text(e).settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      Text(ScreenAllowedAppsModel.knownGap).settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      if let m = list {
        ForEach(m.notes, id: \.self) { n in
          Text(n).settingsFont(alone: .caption, page: 12).foregroundStyle(m.unreadable ? Color.orange : Color.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        if m.unreadable {
          Button("Start a new list") {
            m.startNewList()
            tick += 1
          }
          .buttonStyle(SettingsLinkStyle()).background(PostedOK())
        }
        if let e = m.error {
          Text(e).settingsFont(alone: .caption, page: 12).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("screen-apps-error")
        }
        ForEach(m.rows) { row in
          HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 1) {
              Text(row.name).settingsFont(alone: .body, page: 14)
              if !row.added.isEmpty { Text(row.added).settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary) }
              // the app's id and signer: how the owner tells the real app from one that only has its name
              SettingsDetails(title: "Details") {
                Text([row.bundleID, row.signedBy].filter { !$0.isEmpty }.joined(separator: "\n")).settingsFont(alone: .caption, page: 12)
                  .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
              .settingsFont(alone: .caption, page: 12).accessibilityLabel("Details of \(row.name)").background(PostedOK())
            }
            Spacer()
            Button("Remove") {
              m.remove(row.bundleID)
              tick += 1
            }
            .buttonStyle(SettingsLinkStyle()).accessibilityLabel("Remove \(row.name)").background(PostedOK())
          }
          .accessibilityElement(children: .contain)
        }
      } else {
        Text("Screen control runs only in the installed Talos app.").settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary)
      }
    }
    .onAppear { load() }
  }

  private func load() {
    guard let store = ScreenHelperHost.shared.store else {
      list = nil
      return
    }
    if let m = list, m.store === store { m.refresh() } else { list = ScreenAllowedAppsModel(store: store) }
  }
}
