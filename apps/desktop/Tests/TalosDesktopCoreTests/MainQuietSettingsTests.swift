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
    #expect(obj["feedbackSurveyRate"] as? Int == 0)
    #expect(obj["spinnerTipsEnabled"] as? Bool == false)
    #expect(obj["awaySummaryEnabled"] as? Bool == false)
  }

  @Test func withGuardsTheLaunchFileCarriesThemAndAValueTheGuardsHoldStays() throws {
    var wrote: Data?
    let r = GuardsSettings.applyingToMain(
      to: ["--x"], talosHome: home, read: { $0 == guardsFile ? Data(#"{"tui":"fullscreen","permissions":{"deny":[]}}"#.utf8) : nil }, write: { d, _ in wrote = d })
    #expect(r.args.first == "--settings")
    let data = try #require(wrote)
    let obj = try #require(SettingsJSON.object(data))
    #expect(obj["tui"] as? String == "fullscreen", "the guards' own value is not replaced")
    #expect(obj["feedbackSurveyRate"] as? Int == 0)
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

  @Test func aKeyTheOwnersOwnUserSettingsSetIsHeldBackAndTheRestStay() throws {
    let claude = "/home/alex/.claude"
    let own = Data(#"{"tui":"fullscreen","spinnerTipsEnabled":true}"#.utf8)
    let r = GuardsSettings.applyingToMain(
      to: ["--x"], talosHome: home, read: { $0 == claude + "/settings.json" ? own : nil }, write: { _, _ in Issue.record("no write") },
      ownerClaudeDir: claude)
    let data = Data(r.args[1].utf8)
    let obj = try #require(SettingsJSON.object(data))
    #expect(obj["tui"] == nil && obj["spinnerTipsEnabled"] == nil, "the owner's choices are not replaced")
    #expect(obj["feedbackSurveyRate"] as? Int == 0 && obj["awaySummaryEnabled"] as? Bool == false)
  }

  @Test func withTheGuardsTheOwnersTuiIsNotInTheLaunchFileEither() throws {
    let claude = "/home/alex/.claude"
    var wrote: Data?
    _ = GuardsSettings.applyingToMain(
      to: ["--x"], talosHome: home,
      read: {
        if $0 == guardsFile { return Data(#"{"permissions":{"deny":[]}}"#.utf8) }
        return $0 == claude + "/settings.json" ? Data(#"{"tui":"fullscreen"}"#.utf8) : nil
      }, write: { d, _ in wrote = d }, ownerClaudeDir: claude)
    let data = try #require(wrote)
    let obj = try #require(SettingsJSON.object(data))
    #expect(obj["tui"] == nil && obj["feedbackSurveyRate"] as? Int == 0)
  }

  @Test func aMissingOrUnparseableOwnerFileSetsNone() {
    #expect(GuardsSettings.ownerQuietKeys(claudeDir: "/home/alex/.claude", read: { _ in nil }).isEmpty)
    #expect(GuardsSettings.ownerQuietKeys(claudeDir: "/home/alex/.claude", read: { _ in Data("{nope".utf8) }).isEmpty)
    #expect(GuardsSettings.ownerQuietKeys(claudeDir: "/home/alex/.claude", read: { _ in Data(#"{"tui":"default","other":1}"#.utf8) }) == ["tui"])
  }
}
