import Foundation
import Testing
@testable import TalosDesktopCore

/// Package F of the full-app audit (D7, D8, D41 to D46): the pure rules. Each test fails if its rule is broken.
@Suite("Mac audit package F: core")
struct MacAuditPackageFCoreTests {
  // MARK: D7 talos-app is a shell alias on a fresh checkout

  static let mcp = """
    {"mcpServers":{"other":{"command":"x"},"talos-app":{"command":"bun","args":["run","--cwd","/code/talos-app/apps/bridge","--silent","start"],"env":{"TALOS_APP_HOME":"/home/alex/.config/talos/app"}}}}
    """

  // MARK: D8 the pane opens for the notification

  // MARK: D41 / D42

  @Test func everyStoppedAndBlockedStateRaisesABanner() {
    let notices = [
      SupervisorNotice.needsYou, SupervisorNotice.restarted, SupervisorNotice.stoppedRestarting, SupervisorNotice.resumeFailed,
      SupervisorNotice.confirmFailed, SupervisorNotice.blocked, SupervisorNotice.couldNotStart, SupervisorNotice.crashedNoRestart,
    ]
    for n in notices {
      let e = SupervisorNotice.event(for: n + ": detail")
      #expect(e != nil, "\(n)")
      if let e { #expect(NotificationPolicy.notice(e, agent: "Talos").body.contains("Talos"), "\(n)") }
    }
    #expect(SupervisorNotice.event(for: "") == nil)
  }

  // MARK: D43

  @Test func aSessionInTmuxIsAttachedEvenWithoutALiveChild() {
    #expect(TerminalPane.choose(configured: true, hasLiveChild: false, sessionExists: true) == .attach)
    #expect(TerminalPane.choose(configured: true, hasLiveChild: true, sessionExists: false) == .attach)
    guard case .note(let m) = TerminalPane.choose(configured: true, hasLiveChild: false, sessionExists: false) else {
      Issue.record("nothing to attach to says why")
      return
    }
    #expect(m.contains("Start my agent"))
  }

  // MARK: D44

  // MARK: D45

  @Test func importKeepsTheBridgeVariables() {
    #expect(BridgeEnv.merged([:]) == ["TALOS_APP_BRIDGE": "1", "MCP_PROTOCOL_NEGOTIATION": "legacy"])
    let m = BridgeEnv.merged(["FOO": "1", "MCP_PROTOCOL_NEGOTIATION": "other"])
    #expect(m["FOO"] == "1")
    #expect(m["TALOS_APP_BRIDGE"] == "1")
    #expect(m["MCP_PROTOCOL_NEGOTIATION"] == "legacy")
  }

  // MARK: D46

  @Test func aDeadRelayIsNotSignedOut() {
    #expect(PageState.resolve(pageReady: false, signedIn: false, loadFailed: true) == .unreachable)
    #expect(PageState.resolve(pageReady: false, signedIn: false, loadFailed: false) == .loading)
    #expect(PageState.resolve(pageReady: true, signedIn: false, loadFailed: false) == .signedOut)
    #expect(PageState.resolve(pageReady: true, signedIn: true, loadFailed: false) == .signedIn)
    #expect(PageState.resolve(pageReady: false, signedIn: true, loadFailed: true) == .unreachable, "signed-in profile, relay down")
    #expect(!PageState.unreachable.offersSignIn)
    #expect(!PageState.loading.offersSignIn)
    #expect(PageState.signedOut.offersSignIn)
  }

  // MARK: D13 attachments download inside the app

  @Test func onlyTheRelaysAttachmentRouteIsAFileNotAnAgentPage() {
    let relay = RelayOrigin("https://relay.example.com")!
    func f(_ s: String) -> Bool { WebPolicy.isMediaFile(URL(string: s)!, relay: relay) }
    #expect(f("https://relay.example.com/media/m_01ABC"))
    #expect(f("https://relay.example.com/media/m_01ABC?x=1"))
    #expect(f("https://relay.example.com/%6dedia/m_01ABC"), "escaped spelling is the same path")
    #expect(!f("https://relay.example.com/media/m_01ABC/page"), "agent pages stay in the browser")
    #expect(!f("https://relay.example.com/media/m_01ABC/app"))
    #expect(!f("https://relay.example.com/media/a/../b/page"))
    #expect(!f("https://relay.example.com/media"))
    #expect(!f("https://evil.example/media/m_01ABC"), "another origin is never fetched with the app's session")
    #expect(!f("http://relay.example.com/media/m_01ABC"))
    #expect(!f("https://relay.example.com/other/m_01ABC"))
  }

  @Test func aFilenameFromTheWireCannotChooseAFolderOrHideItself() {
    #expect(DownloadRules.safeFilename("../../etc/passwd") == "etcpasswd")
    #expect(DownloadRules.safeFilename(".hidden") == "hidden")
    #expect(DownloadRules.safeFilename("a\u{0}b\n.txt") == "ab.txt")
    #expect(DownloadRules.safeFilename("") == "download")
    #expect(DownloadRules.safeFilename("...") == "download")
    #expect(DownloadRules.safeFilename(String(repeating: "a", count: 500)).count == 120)
  }

  // MARK: review round: the typed command must be runnable

  @Test func adoptKeepsTheBridgeVariablesEvenWhenTheEnvironmentCantBeRead() {
    var plan = AdoptPlan(
      pid: 1, agentDir: "/home/alex/agent", claudePath: "auto", args: [], env: [:], sessionId: nil, envReadable: false)
    let applied = plan.applied(to: .defaults, home: "/home/alex")
    #expect(applied.env["TALOS_APP_BRIDGE"] == "1", "\(applied.env)")
    #expect(applied.env["MCP_PROTOCOL_NEGOTIATION"] == "legacy")
    plan.envReadable = true
    plan.env = ["FOO": "1"]
    let readable = plan.applied(to: .defaults, home: "/home/alex")
    #expect(readable.env["FOO"] == "1")
    #expect(readable.env["TALOS_APP_BRIDGE"] == "1")
  }
}
