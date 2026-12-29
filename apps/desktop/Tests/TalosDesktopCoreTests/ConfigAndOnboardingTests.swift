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
