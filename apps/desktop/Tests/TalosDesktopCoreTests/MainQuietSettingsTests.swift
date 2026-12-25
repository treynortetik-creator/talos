import Foundation
import Testing
@testable import TalosDesktopCore

/// Issue 1439 on Main (0.1.24): Main's one `--settings` carries the keys that hide Claude Code's harmless one-time notices, as a thread's does
/// (the twin of apps/bridge/test/main-launch-quiet.test.ts). A key the guards' file already holds stays; the owner's own `--settings` is untouched;
/// no key answers a consent question.
@Suite("Main's launch settings hide the harmless notices")
struct MainQuietSettingsTests {
  let home = "/home/alex/.talos"
  var guardsFile: String { GuardsSettings.path(talosHome: home) }

  @Test func withoutGuardsTheInlineSettingsCarryEveryQuietKey() throws {
    let r = GuardsSettings.applyingToMain(to: ["--x"], talosHome: home, read: { _ in nil }, write: { _, _ in Issue.record("no write") })
    let obj = try #require(SettingsJSON.object(Data(r.args[1].utf8)))
    #expect(obj["tui"] as? String == "default")
    #expect(obj["feedbackSurveyRate"] as? Int == 0 && obj["cleanupPeriodDays"] as? Int == 36_500)
    #expect(obj["spinnerTipsEnabled"] as? Bool == false)
    #expect(obj["awaySummaryEnabled"] as? Bool == false)
  }

  @Test func theOwnersOwnSettingsIsLeftAlone() {
    let r = GuardsSettings.applyingToMain(
      to: ["--x", "--settings", "/home/alex/mine.json"], talosHome: home, read: { _ in nil }, write: { _, _ in Issue.record("no write") })
    #expect(r.args.contains("/home/alex/mine.json"))
    #expect(!r.args.joined(separator: " ").contains("tui"))
  }

  @Test func noKeyAnswersAConsentQuestion() {
    let s = GuardsSettings.quietingNotices([:])
    for k in ["skipDangerousModePermissionPrompt", "skipAutoPermissionPrompt", "enableAllProjectMcpServers", "autoCompactWindow"] { #expect(s[k] == nil, "\(k)") }
  }

}
