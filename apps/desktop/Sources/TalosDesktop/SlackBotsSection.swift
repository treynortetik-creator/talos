import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// Settings, Advanced, "Slack bots" (#1812): one row per bot connection the bridge lists in config.json's `slack_reply`, each with a
/// secure field and Save / Remove. Shown only when that key is there. The token is typed here and goes to `talos-app slack bot-token`
/// through a pty (`SlackBotTokenRun`); it never reaches the web page, the clipboard, a log or a file, and the field is empty again the
/// moment Save is pressed. The stored token is never read back.
struct SlackBotsSection: View {
  let configPath: String
  let config: DesktopConfig
  let typed: SettingsTyped
  /// As the one row "Slack key" of Setup, which is there on every Mac and says so where there is no connection.
  var asRow = false
  @State private var rows: [SlackBots.Row]?

  var body: some View {
    Group {
      if asRow {
        SettingsMacRow(.slackKey, line: rows?.isEmpty == false ? nil : "This Mac has no Slack connection.") {
          EmptyView()
        } below: {
          ForEach(rows ?? [], id: \.id) { SlackBotRow(row: $0, config: config, typed: typed, onChanged: reload).padding(.horizontal, -18) }
        }
      } else if let rows {
        SettingsSection(title: "Slack bots") {
          if rows.isEmpty {
            SettingsCaption("No Slack bot connections yet.", size: 12)
          } else {
            SettingsCard {
              ForEach(Array(rows.enumerated()), id: \.element.id) { i, row in
                if i > 0 { SettingsDivider() }
                SlackBotRow(row: row, config: config, typed: typed, onChanged: reload)
              }
            }
          }
        }
      }
    }
    .onAppear { reload() }
  }

  private func reload() { rows = SlackBots.rows(fromConfig: FileManager.default.contents(atPath: configPath)) }
}

private struct SlackBotRow: View {
  let row: SlackBots.Row
  let config: DesktopConfig
  @ObservedObject var typed: SettingsTyped
  let onChanged: () -> Void
  private var draft: SlackBots.TokenDraft { typed.slackTokens[row.id] ?? .init() }
  @State private var busy = false
  @State private var note = ""
  @State private var ok = true
  @State private var confirmRemove = false

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(row.name).settingsFont(14).foregroundStyle(SP.ink)
      SettingsCaption(SlackBots.statusWords(row.status), color: row.status == .invalid ? SP.orange : SP.muted, size: 12)
      HStack(spacing: 8) {
        SecureField("xoxb-\u{2026}", text: Binding(get: { draft.text }, set: { typed.slackTokens[row.id] = .init(text: $0) }))
          .settingsField()
          .font(.system(.body, design: .monospaced))
          .onSubmit { save() }
          .accessibilityLabel("Bot token for \(row.name)")
        Button("Save") { save() }.buttonStyle(SettingsPillStyle(height: 40)).disabled(busy || draft.isEmpty)
        Button("Remove") { confirmRemove = true }.buttonStyle(SettingsPillStyle(kind: .danger, height: 40))
          .disabled(busy || !SlackBots.canRemove(row.status))
      }
      if !note.isEmpty {
        SettingsCaption(note, color: ok ? SP.muted : SP.danger, size: 12).accessibilityIdentifier("slack-bot-note-\(row.id)")
      }
    }
    .padding(.horizontal, 18).padding(.vertical, 11)
    .confirmationDialog(SlackBots.removeTitle, isPresented: $confirmRemove, titleVisibility: .visible) {
      Button("Remove", role: .destructive) { remove() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(SlackBots.removeBody)
    }
  }

  private func save() {
    var bytes = typed.slackTokens[row.id, default: .init()].take()  // the field is empty from here on, whatever happens next
    guard !bytes.isEmpty, !busy else {
      for i in bytes.indices { bytes[i] = 0 }
      return
    }
    busy = true
    note = ""
    let id = row.id, cfg = config
    Task.detached {
      let res = SlackBotTokenRun.save(cli: TalosAppCLI.owner(config: cfg), connection: id, token: &bytes)
      await MainActor.run { finish(res) }
    }
  }

  private func remove() {
    guard !busy else { return }
    busy = true
    note = ""
    let id = row.id, cfg = config
    Task.detached {
      let res = SlackBotTokenRun.remove(cli: TalosAppCLI.owner(config: cfg), connection: id)
      await MainActor.run { finish(res) }
    }
  }

  private func finish(_ res: SlackBotTokenRun.Result) {
    busy = false
    ok = res.ok
    note = res.line
    onChanged()  // the status words follow what the bridge wrote
  }
}
