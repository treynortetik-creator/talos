import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("DesktopConfig (D1 schema)")
struct DesktopConfigSchemaTests {
  @Test func aD0EraFileDecodesWithDefaults() throws {
    let old = #"{"v":1,"agent_dir":"~/x","claude_path":"auto","args":[],"env":{},"session":{"id":null,"confirmed_at":null,"approved_dev_channels":[]},"auto_restart":true,"auto_confirm_restart":true,"start_session_on_launch":true,"open_terminal_on_dialog":true,"start_at_login":false,"relay_url":"https://relay.example.com"}"#
    let c = try DesktopConfig.decode(Data(old.utf8))
    #expect(c.host == .auto)
    #expect(c.session.previousIds == [])
    #expect(c.session.confirmedCliVersion == nil)
    #expect(c.hotkeys.compose == "ctrl+opt+space")
    #expect(c.agentDir == "~/x")
  }

  @Test func savesAtomicallyWith0600() throws {
    let dir = TestTemp.base + "talos-cfg-\(UUID().uuidString.prefix(6))"
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/desktop.json"
    var c = DesktopConfig.defaults
    c.session.id = "x"
    try ConfigFile.save(c, to: path)
    try ConfigFile.save(c, to: path)
    let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
    #expect(mode == 0o600)
    let back = try ConfigFile.load(path)
    #expect(back == c)
    let files = try FileManager.default.contentsOfDirectory(atPath: dir)
    #expect(files == ["desktop.json"], "no temp files left")
    let missing = try ConfigFile.load(dir + "/missing.json")
    #expect(missing == nil)
  }

}

@Suite("PermissionsModel")
struct PermissionsModelTests {
}

@Suite("AdoptPlan and CrashPost")
struct AdoptAndPostTests {
  let id = "0f1e2d3c-4b5a-4968-8776-655443322110"

  @Test func prefillsFromASnapshot() {
    let snap = ProcessSnapshot(
      pid: 7, ppid: 1, pgid: 7, startTime: 1,
      argv: ["claude", "--dangerously-skip-permissions", "--channels", "plugin:t@x", "--resume", id],
      env: ["TALOS_APP_BRIDGE": "1", "PATH": "/usr/bin", "TERM_PROGRAM": "Apple_Terminal", "SHLVL": "2"],
      cwd: "/home/example/agent")
    let p = AdoptPlan.from(snapshot: snap, agentsEntry: nil, loginEnv: ["PATH": "/usr/bin"])
    #expect(p?.agentDir == "/home/example/agent")
    #expect(p?.claudePath == "auto")
    #expect(p?.args == ["--dangerously-skip-permissions", "--channels", "plugin:t@x"])
    #expect(p?.env == ["TALOS_APP_BRIDGE": "1"])
    #expect(p?.sessionId == id)
    #expect(p?.envReadable == true)
    let c = p?.applied(to: .defaults, home: "/home/example")
    #expect(c?.agentDir == "~/agent")
    #expect(c?.session.id == id && c?.session.confirmedAt == nil)
  }

  @Test func agentsEntryWinsAndUnreadableEnvKeepsTheConfig() {
    let snap = ProcessSnapshot(pid: 7, ppid: 1, pgid: 7, startTime: 1, argv: ["/x/claude"], env: [:], cwd: "/a")
    let e = AgentEntry(kind: "interactive", pid: 7, sessionId: id, status: "idle", cwd: "/a")
    let p = AdoptPlan.from(snapshot: snap, agentsEntry: e, loginEnv: [:])
    #expect(p?.sessionId == id && p?.claudePath == "/x/claude" && p?.envReadable == false)
    var base = DesktopConfig.defaults
    base.env = ["KEEP": "1"]
    #expect(p?.applied(to: base, home: "/h").env == BridgeEnv.merged(["KEEP": "1"]))  // kept, plus the bridge variables (D45)
  }

}
