import Foundation
import Testing

@testable import TalosDesktopCore

/// Settings, Advanced, "Slack bots" (#1812): when the section shows, what it says, and what Save and Remove run.
@Suite("Slack bots section")
struct SlackBotsTests {
  private func config(_ json: String) -> Data { Data(json.utf8) }

  @Test func aConnectionIdThatCouldPassForAnOptionGetsNoRow() throws {
    let rows = try #require(
      SlackBots.rows(fromConfig: config(#"{"slack_reply": {"--remove": {"name": "x", "status": "set"}, "a b": {"name": "y"}, "ok_1": {"name": "z"}}}"#)))
    #expect(rows.map(\.id) == ["ok_1"])
  }

  @Test func theChildEnvironmentLosesBothMarkersTheBridgeRefuses() {
    let env = SlackBots.childEnv([
      "PATH": "/usr/bin", "HOME": "/home/alex", "CLAUDECODE": "1", "TALOS_APP_WORKER_NONCE": "n", "CLAUDE_CODE_SESSION_ID": "s",
      "TALOS_APP_WORKER_THREAD": "t",
    ])
    #expect(env == ["PATH": "/usr/bin", "HOME": "/home/alex"])
  }

  @Test func aTokenThatCameBackThroughTheTerminalIsBlankedOut() {
    let secret = "xoxb" + "-SECRET-1"  // built at run time: a literal would look like a real token to the token-shape check
    let line = SlackBots.outputLine("Paste the bot token (it won't show):\r\nrejected \(secret)\r\n", secret: secret)
    #expect(!line.contains(secret))
    #expect(line == "rejected …")
  }

  @Test func theFieldIsEmptyAfterTakeOnEveryPath() {
    for typed in ["xoxb-1", "  xoxb-2 \n", "", "   ", "\t"] {
      var d = SlackBots.TokenDraft(text: typed)
      let bytes = d.take()
      #expect(d.text == "", "\(typed.debugDescription) left the field filled")
      #expect(bytes == Array(typed.trimmingCharacters(in: .whitespacesAndNewlines).utf8))
    }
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

  /// #2051: every reader of the thread folders sees the SDK threads too (the pane lists leave them out: they are the bridge runner's).
  @Test func theSharedFolderListHoldsPaneAndSdkThreadsAndEveryUserOfItSeesThem() {
    let cfg = Data(#"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},{"id":"p","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/pane"}},{"id":"s","kind":"fixed","session":"dedicated","runtime":"sdk","session_opts":{"cwd":"/home/alex/sdk"}}]}"#.utf8)
    let parsed = DedicatedSettings.parse(cfg)
    #expect(parsed.sdkThreads["s"] != nil && parsed.threads["s"] == nil, "an SDK thread is not in the pane list")
    #expect(Set(parsed.folders) == ["/home/alex/pane", "/home/alex/sdk"])
    let guards = GuardsRefresh.sessionFolders(talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", configJSON: cfg, tmpRoots: [], realPath: { $0 })
    #expect(guards.contains("/home/alex/sdk") && guards.contains("/home/alex/pane"))
    let setup = AgentFolderSetup.sessionFolders(talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", configJSON: cfg, supportDir: "/home/alex/support")
    #expect(setup.contains("/home/alex/sdk") && setup.contains("/home/alex/pane"))
  }
}
