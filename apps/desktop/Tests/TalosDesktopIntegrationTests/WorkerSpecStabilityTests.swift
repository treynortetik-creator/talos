import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

enum SpecProbe {
  static let sessionId = "11111111-2222-4333-8444-555555555555"

  /// A new folder for the fixture, under the tests' temp folder.
  static func dir() throws -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("talos-spec-probe-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return Rig.realPath(d)
  }

  static func env(_ root: String) -> [String: String] {
    ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": root + "/home", "LANG": "en_US.UTF-8"]
  }

  /// The fixture: an agent folder and an owner's ~/.claude whose settings run many hooks (each its own script), and a status line.
  static func make(_ root: String) throws {
    for d in ["/agent/.claude", "/home/.claude", "/talos-home"] {
      try FileManager.default.createDirectory(atPath: root + d, withIntermediateDirectories: true)
    }
    func hooks(_ tag: String) -> String {
      let events = (1...24).map { e in
        let cmds = (1...3).map { c in #"{"type":"command","command":"python3 hooks/\#(tag)-\#(e)-\#(c).py --flag"}"# }.joined(separator: ",")
        return #""Event\#(e)":[{"matcher":"m\#(e)","hooks":[\#(cmds)]}]"#
      }.joined(separator: ",")
      return #"{"hooks":{\#(events)},"statusLine":{"type":"command","command":"sh /opt/\#(tag)/status.sh","padding":0}}"#
    }
    try hooks("agent").write(toFile: root + "/agent/.claude/settings.json", atomically: true, encoding: .utf8)
    try hooks("owner").write(toFile: root + "/home/.claude/settings.json", atomically: true, encoding: .utf8)
    try #"{"mcpServers":{"talos-app":{"command":"talos-app","args":["mcp"],"env":{"B":"2","A":"1","C":"3"}}}}"#
      .write(toFile: root + "/agent/.mcp.json", atomically: true, encoding: .utf8)
    try #"{"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"trip","kind":"fixed","session":"dedicated"}]}"#
      .write(toFile: root + "/talos-home/config.json", atomically: true, encoding: .utf8)
  }
}
