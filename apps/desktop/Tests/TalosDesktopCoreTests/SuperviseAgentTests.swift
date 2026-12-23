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

  @Test("#1277: after 3 asks in a row that leave it stopped the app backs off to every 15 minutes; a running helper resets it")
  func backsOff() {
    var now = Date(timeIntervalSince1970: 1_000_000)
    var t = SuperviseAgent.RestartTracker()
    for _ in 0..<3 {
      #expect(t.shouldAsk(state: .idle, now: now))
      t.asked(at: now)
      t.result(.idle)
      now = now.addingTimeInterval(61)
    }
    #expect(t.backedOff)
    let last = now.addingTimeInterval(-61)  // the third ask
    #expect(!t.shouldAsk(state: .idle, now: now))  // a minute later is no longer enough
    #expect(!t.shouldAsk(state: .idle, now: last.addingTimeInterval(14 * 60)))
    #expect(t.shouldAsk(state: .idle, now: last.addingTimeInterval(15 * 60)))
    t.result(.running(pid: 9))
    #expect(!t.backedOff)
    #expect(t.shouldAsk(state: .idle, now: now))
  }

  private func object(_ c: SuperviseAgent.SettingsChange) throws -> [String: Any] {
    guard case .write(let d) = c else { Issue.record("expected a write"); return [:] }
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }

  @Test("a file that already says it is not rewritten, even when it spells the folder with ~")
  func unchanged() {
    let text = Data(#"{"agent_dir":"~/talos-agent","claude_path":"auto","workers":false}"#.utf8)
    #expect(SuperviseAgent.settings(existing: text, agentDir: "/home/alex/talos-agent/", userHome: home) == .none)
  }

  @Test("a differing agent_dir is corrected, a claude_path the owner set stays, and every other field is kept")
  func differs() throws {
    let text = Data(#"{"agent_dir":"/home/alex/old","claude_path":"/x/claude","workers":false,"main":{"runtime":"sdk"},"env":{"A":"b"}}"#.utf8)
    let o = try object(SuperviseAgent.settings(existing: text, agentDir: "/home/alex/talos-agent", userHome: home))
    #expect(o["agent_dir"] as? String == "/home/alex/talos-agent")
    #expect(o["claude_path"] as? String == "/x/claude")
    #expect(o["workers"] as? Bool == false)
    #expect((o["main"] as? [String: Any])?["runtime"] as? String == "sdk")
    #expect((o["env"] as? [String: Any])?["A"] as? String == "b")
  }

  @Test("a file with only agent_dir right still gets claude_path, and nothing else changes")
  func claudeMissing() throws {
    let o = try object(SuperviseAgent.settings(existing: Data(#"{"agent_dir":"/home/alex/talos-agent","auto_restart":false}"#.utf8), agentDir: "/home/alex/talos-agent", userHome: home))
    #expect(o["claude_path"] as? String == "auto")
    #expect(o["auto_restart"] as? Bool == false)
  }

  @Test("a file that is not a JSON object is left alone, never replaced")
  func unreadable() {
    #expect(SuperviseAgent.settings(existing: Data("not json".utf8), agentDir: "/a", userHome: home) == .unreadable)
    #expect(SuperviseAgent.settings(existing: Data("[1]".utf8), agentDir: "/a", userHome: home) == .unreadable)
  }

  @Test("no token or secret is ever written: the output holds only the keys that were there plus the two")
  func noSecret() throws {
    let o = try object(SuperviseAgent.settings(existing: Data(#"{"agent_dir":"/x"}"#.utf8), agentDir: "/home/alex/talos-agent", userHome: home))
    #expect(o.keys.sorted() == ["agent_dir", "claude_path"])
  }
}
