import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// What a project thread starts with on the Mac, by the cases the bridge's own supervisor is held to (packages/protocol/fixtures/projects.json).
@Suite("Project start")
struct ProjectStartTests {
  @Test func theSharedCases() throws {
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardized
    let data = try Data(contentsOf: repo.appendingPathComponent("packages/protocol/fixtures/projects.json"))
    let cases = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    for c in try #require(cases["threads"] as? [[String: Any]]) {
      #expect(ProjectStart.settings(of: c["thread"] as? [String: Any] ?? [:])?.key == c["key"] as? String, "\(c)")
    }
    for (key, text) in try #require(cases["openings"] as? [String: String]) {
      let p = ProjectStart.Settings(lookup: key.contains("lookup"), agentFolder: key.contains("folder"))
      #expect(ProjectStart.opening("site", stateFile: "/p/.talos-threads/site.state.md", agentDir: "/a", p) == text)
    }
    #expect(ProjectStart.lockedCommands == cases["locked"] as? String)
    let lock = try #require(cases["lock"] as? [String: Any])
    #expect(ProjectLock.text(closed: try #require(lock["closed"] as? [String]), home: try #require(lock["home"] as? String)) == lock["rules"] as? String)
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-project-\(UUID().uuidString.prefix(8))")
    let fm = FileManager.default
    defer { try? fm.removeItem(atPath: base) }
    for d in ["agent/site", "Documents/agent", "Documents/Garden", "agent-site"] {
      try fm.createDirectory(atPath: base + "/" + d, withIntermediateDirectories: true)
    }
    try fm.createSymbolicLink(atPath: base + "/link-to-agent", withDestinationPath: base + "/agent")
    for c in try #require(cases["folders"] as? [[String: Any]]) {
      let why = ProjectStart.folderProblem(base + "/\(c["folder"]!)", agentDir: base + "/\(c["agent"]!)")
      #expect((why == nil) == (c["ok"] as? Bool), "\(c)")
    }
    // the agent's folder, its memory and its conversations are closed, and the state file is the project's own
    let closed = ProjectStart.closed(agentDir: base + "/agent", claudeDirs: ["/c"], memory: .init(enabled: true, directory: "/m"))
    #expect(closed.contains(base + "/agent") && closed.contains("/m") && closed.contains { $0.hasPrefix("/c/projects/") })
    let garden = base + "/Documents/Garden"
    let state = ThreadStateSeed.stateHome(cwd: garden, agentDir: base + "/agent", threadId: "site", project: true)
    #expect(state.file == garden + "/.talos-threads/site.state.md")
    let config = #"{"dedicated":{"enabled":false},"threads":[{"id":"site","kind":"fixed","parent_id":"not_an_agent_thread"},{"id":"plain","kind":"fixed","session":"dedicated"}]}"#
    let read = DedicatedSettings.parse(Data(config.utf8))
    #expect(read.threads.keys.sorted() == ["site"] && read.threads["site"]?.sub == nil)
    let agents = WorkersFile.Launched(cwd: garden, model: "inherit", effort: nil, mcp_allow: nil)
    #expect(LaunchChange.kindMoved(agents, project: "lookup") && !LaunchChange.kindMoved(agents, project: nil))
  }
}
