import Foundation
import Testing

@testable import TalosDesktopCore

/// Settings, Advanced, "Slack bots" (#1812): when the section shows, what it says, and what Save and Remove run.
@Suite("Slack bots section")
struct SlackBotsTests {
  private func config(_ json: String) -> Data { Data(json.utf8) }

  @Test func theSectionIsHiddenWithoutASlackReplyKey() {
    #expect(SlackBots.rows(fromConfig: nil) == nil)
    #expect(SlackBots.rows(fromConfig: config("{}")) == nil)
    #expect(SlackBots.rows(fromConfig: config("not json")) == nil)
    #expect(SlackBots.rows(fromConfig: config(#"{"slack_reply": "yes"}"#)) == nil)
    // the key with no connections is a bridge that supports it and has none: shown, with no rows
    #expect(SlackBots.rows(fromConfig: config(#"{"slack_reply": {}}"#)) == [])
  }

  @Test func oneRowPerConnectionWithItsNameAndStatus() throws {
    let rows = try #require(
      SlackBots.rows(
        fromConfig: config(
          #"{"slack_reply": {"c2": {"name": "Zed", "status": "invalid"}, "c1": {"name": "Acme", "status": "set"}, "c3": {"name": "", "status": "wat"}}}"#)
      ))
    #expect(rows.map(\.id) == ["c1", "c2", "c3"])
    #expect(rows.map(\.name) == ["Acme", "Zed", "c3"], "an empty name falls back to the id")
    #expect(rows.map(\.status) == [.set, .invalid, .none], "an unknown status reads as not set up")
  }

  @Test func aConnectionIdThatCouldPassForAnOptionGetsNoRow() throws {
    let rows = try #require(
      SlackBots.rows(fromConfig: config(#"{"slack_reply": {"--remove": {"name": "x", "status": "set"}, "a b": {"name": "y"}, "ok_1": {"name": "z"}}}"#)))
    #expect(rows.map(\.id) == ["ok_1"])
  }

  @Test func theThreeStatusWordsAreTheSpecsOwn() {
    #expect(SlackBots.statusWords(.none) == "Not set up: replies need a card from you and the bot can't send yet")
    #expect(SlackBots.statusWords(.set) == "Ready: replies go out as the bot")
    #expect(SlackBots.statusWords(.invalid) == "The token stopped working: paste a new one")
  }

  @Test func theArgumentsNameTheConnectionAndNothingElse() {
    #expect(SlackBots.args(connection: "c1", remove: false) == ["slack", "bot-token", "c1"])
    #expect(SlackBots.args(connection: "c1", remove: true) == ["slack", "bot-token", "c1", "--remove"])
  }

  @Test func theChildEnvironmentLosesBothMarkersTheBridgeRefuses() {
    let env = SlackBots.childEnv([
      "PATH": "/usr/bin", "HOME": "/home/alex", "CLAUDECODE": "1", "TALOS_APP_WORKER_NONCE": "n", "CLAUDE_CODE_SESSION_ID": "s",
      "TALOS_APP_WORKER_THREAD": "t",
    ])
    #expect(env == ["PATH": "/usr/bin", "HOME": "/home/alex"])
  }

  @Test func theOutputLineIsTheOneLineAfterThePrompt() {
    #expect(SlackBots.outputLine("Paste the bot token (it won't show):\r\nSaved: replies go out as @bot in Team.\r\n") == "Saved: replies go out as @bot in Team.")
    #expect(SlackBots.outputLine("\u{1B}[2KDM the bot once, then run this again.\r\n") == "DM the bot once, then run this again.")
    #expect(SlackBots.outputLine("") == "")
  }

  @Test func aTokenThatCameBackThroughTheTerminalIsBlankedOut() {
    let secret = "xoxb" + "-SECRET-1"  // built at run time: a literal would look like a real token to the token-shape check
    let line = SlackBots.outputLine("Paste the bot token (it won't show):\r\nrejected \(secret)\r\n", secret: secret)
    #expect(!line.contains(secret))
    #expect(line == "rejected …")
  }

  @Test func theAppListsTheFeatureInItsUserAgent() {
    #expect(SlackBots.feature == "slack-bot-token")
    #expect(WebPolicy.shellFeatures.contains("slack-bot-token"))
    #expect(WebPolicy.userAgentApplicationName(version: "1.2.3").contains("TalosFeatures/"))
    #expect(WebPolicy.userAgentApplicationName(version: "1.2.3").hasSuffix(",slack-bot-token"))
  }

  @Test func theFieldIsEmptyAfterTakeOnEveryPath() {
    for typed in ["xoxb-1", "  xoxb-2 \n", "", "   ", "\t"] {
      var d = SlackBots.TokenDraft(text: typed)
      let bytes = d.take()
      #expect(d.text == "", "\(typed.debugDescription) left the field filled")
      #expect(bytes == Array(typed.trimmingCharacters(in: .whitespacesAndNewlines).utf8))
    }
  }

  @Test func removeIsOnlyOfferedWhenATokenIsSetUp() {
    #expect(!SlackBots.canRemove(.none))
    #expect(SlackBots.canRemove(.set))
    #expect(SlackBots.canRemove(.invalid))
  }

  @Test func theSharedResolverRefusesWhatTheGuardsRefreshRefuses() {
    let hook = "\"/opt/homebrew/bin/bun\" \"/home/alex/co/apps/bridge/src/cli.ts\" guard-hook --config x"
    let settings = try? JSONSerialization.data(withJSONObject: ["hooks": ["PreToolUse": [["hooks": [["command": hook]]]]]])
    func go(_ unsafe: [String], exec: Bool = true) -> GuardsRefresh.Resolved {
      GuardsRefresh.resolveCommand(
        settings: settings, bunCandidates: ["/opt/homebrew/bin/bun"], unsafeRoots: unsafe, isExecutable: { _ in exec }, realPath: { $0 },
        fileExists: { _ in true })
    }
    #expect(go([]) == .command(["/opt/homebrew/bin/bun", "/home/alex/co/apps/bridge/src/cli.ts"]))
    #expect(go(["/home/alex/co"]) == .failed("checkout in a session folder"))
    #expect(go(["/opt/homebrew"]) == .failed("bun in a session folder"))
    #expect(go([], exec: false) == .failed("bun not found"))
    #expect(GuardsRefresh.resolveCommand(settings: nil, bunCandidates: [], unsafeRoots: [], isExecutable: { _ in true }, realPath: { $0 }, fileExists: { _ in true }) == .failed("guards settings unreadable"))
  }

  @Test func theSharedFolderListHoldsPaneAndSdkThreadsAndEveryUserOfItSeesThem() {
    let cfg = Data(#"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},{"id":"p","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/pane"}},{"id":"s","kind":"fixed","session":"dedicated","runtime":"sdk","session_opts":{"cwd":"/home/alex/sdk"}}]}"#.utf8)
    #expect(Set(DedicatedSettings.parse(cfg).folders) == ["/home/alex/pane", "/home/alex/sdk"])
    let guards = GuardsRefresh.sessionFolders(talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", configJSON: cfg, tmpRoots: [], realPath: { $0 })
    #expect(guards.contains("/home/alex/sdk") && guards.contains("/home/alex/pane"))
    let setup = AgentFolderSetup.sessionFolders(talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", configJSON: cfg, supportDir: "/home/alex/support")
    #expect(setup.contains("/home/alex/sdk") && setup.contains("/home/alex/pane"))
  }
}
