import SwiftUI
import TalosDesktopCore

/// Settings → Permissions: the switch "Let my agent use any app", then "Apps your agent may control": the apps the owner let agents see and drive on this Mac (screen helper
/// lane 3), each with Remove. Adding happens only from the owner's card on the phone; this section only shows and takes away.
struct ScreenAllowedAppsSection: View {
  @ObservedObject var model: SupervisorController
  @State private var list: ScreenAllowedAppsModel?
  @State private var tick = 0

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      let _ = tick
      SettingsSwitchRow(
        title: ScreenAllowedAppsModel.anyAppTitle,
        isOn: Binding(get: { model.configNow.screenAnyApp }, set: { v in model.saveSetting { $0.screenAnyApp = v } }), size: 14
      )
      .accessibilityIdentifier("screen-any-app")
      SettingsCaption(ScreenAllowedAppsModel.anyAppHelp, size: 12)
      SettingsDivider()
      HStack {
        Text(ScreenAllowedAppsModel.title).font(.headline)
        Spacer()
        Button("Refresh list") {
          load()
          tick += 1
        }
      }
      if model.configNow.screenAnyApp {
        Text(ScreenAllowedAppsModel.listNotNeeded).font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("screen-list-not-needed")
      }
      if let e = ScreenAllowedAppsModel.explainerText(anyApp: model.configNow.screenAnyApp) {
        Text(e).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      Text(ScreenAllowedAppsModel.knownGap).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      if let m = list {
        ForEach(m.notes, id: \.self) { n in
          Text(n).font(.caption).foregroundStyle(m.unreadable ? Color.orange : Color.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        if m.unreadable {
          Button("Start a new list") {
            m.startNewList()
            tick += 1
          }
        }
        if let e = m.error {
          Text(e).font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("screen-apps-error")
        }
        ForEach(m.rows) { row in
          HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 1) {
              Text(row.name)
              if !row.added.isEmpty { Text(row.added).font(.caption).foregroundStyle(.secondary) }
              // the app's id and signer: how the owner tells the real app from one that only has its name
              DisclosureGroup("Details") {
                Text([row.bundleID, row.signedBy].filter { !$0.isEmpty }.joined(separator: "\n")).font(.caption)
                  .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
              .font(.caption).accessibilityLabel("Details of \(row.name)")
            }
            Spacer()
            Button("Remove") {
              m.remove(row.bundleID)
              tick += 1
            }
            .accessibilityLabel("Remove \(row.name)")
          }
          .accessibilityElement(children: .contain)
        }
      } else {
        Text("Screen control runs only in the installed Talos app.").font(.caption).foregroundStyle(.secondary)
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
