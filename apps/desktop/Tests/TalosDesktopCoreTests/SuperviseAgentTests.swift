import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Background helper: state words and supervisor.json")
struct SuperviseAgentTests {
  let home = "/home/alex"

  @Test("#1277: a loaded helper with no process is started again, at most once a minute, also while the owner has stopped Main")
  func restartsAnIdleHelper() {
    let now = Date(timeIntervalSince1970: 1_000_000)
    var t = SuperviseAgent.RestartTracker()
    #expect(t.shouldAsk(state: .idle, now: now))
    t.asked(at: now)
    #expect(!t.shouldAsk(state: .idle, now: now.addingTimeInterval(30)))
    #expect(t.shouldAsk(state: .idle, now: now.addingTimeInterval(61)))
    #expect(!SuperviseAgent.RestartTracker().shouldAsk(state: .running(pid: 7), now: now))
    // not loaded means the owner turned it off (or it was never set up): the launch-time install is the only thing that loads it
    #expect(!SuperviseAgent.RestartTracker().shouldAsk(state: .notLoaded, now: now))
  }

  private func object(_ c: SuperviseAgent.SettingsChange) throws -> [String: Any] {
    guard case .write(let d) = c else { Issue.record("expected a write"); return [:] }
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }

  @Test("a file with only agent_dir right still gets claude_path, and nothing else changes")
  func claudeMissing() throws {
    let o = try object(SuperviseAgent.settings(existing: Data(#"{"agent_dir":"/home/alex/talos-agent","auto_restart":false}"#.utf8), agentDir: "/home/alex/talos-agent", userHome: home))
    #expect(o["claude_path"] as? String == "auto")
    #expect(o["auto_restart"] as? Bool == false)
  }

  @Test("no token or secret is ever written: the output holds only the keys that were there plus the two")
  func noSecret() throws {
    let o = try object(SuperviseAgent.settings(existing: Data(#"{"agent_dir":"/x"}"#.utf8), agentDir: "/home/alex/talos-agent", userHome: home))
    #expect(o.keys.sorted() == ["agent_dir", "claude_path"])
  }
}
