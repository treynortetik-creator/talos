import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Background helper: state words and supervisor.json")
struct SuperviseAgentTests {
  let home = "/home/alex"

  @Test("the state is read from launchctl print: not loaded, loaded with no process, or running with its pid")
  func states() {
    #expect(SuperviseAgent.state(printStatus: 113, printOutput: "") == .notLoaded)
    #expect(SuperviseAgent.state(printStatus: 0, printOutput: "com.talos.supervise = {\n\tstate = waiting\n}\n") == .idle)
    #expect(SuperviseAgent.state(printStatus: 0, printOutput: "com.talos.supervise = {\n\tstate = running\n\tpid = 4242\n}\n") == .running(pid: 4242))
  }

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

  @Test("a loaded helper with no process reads \"stopped\", never \"starting\"")
  func stopped() {
    #expect(SuperviseAgent.menuLine(.idle) == "Background helper: stopped")
    #expect(!SuperviseAgent.menuLine(.idle).contains("starting"))
  }

  @Test("a refused or failed install shows its first line under the state, in plain words; a running helper shows none")
  func problemUnderState() {
    let plain = "The background helper is already set up for another Talos home, so the app did not change it."
    let note = plain + "\ntalos-app supervise launchd: the background helper serves /home/alex/a; turn it off there first"
    #expect(SuperviseAgent.menuLines(.notLoaded, problem: note) == ["Background helper: not running", plain])
    #expect(SuperviseAgent.menuLines(.idle, problem: note) == ["Background helper: stopped", plain])
    #expect(SuperviseAgent.menuLines(.running(pid: 3), problem: note) == ["Background helper: running"])
    #expect(SuperviseAgent.menuLines(.notLoaded, problem: "") == ["Background helper: not running"])
  }

  @Test("a first line with engineer words or a path is replaced by a plain one, and every shown line passes the word guard")
  func problemWords() {
    for raw in ["launchctl bootstrap failed (exit 5)", "talos-app supervise launchd: no", "supervisor.json is not a JSON object; left as it is", "could not reach the relay", "see /home/alex/x"] {
      let lines = SuperviseAgent.menuLines(.notLoaded, problem: raw)
      #expect(lines.count == 2)
      #expect(lines[1] == "It could not be set up; the details are in the log.")
      #expect(MacWords.forbiddenWords(in: lines[1]).isEmpty)
    }
  }

  @Test("the home sent to talos-app is absolute: ~ is resolved against the user's home, an absolute one is only tidied")
  func expanded() {
    #expect(SuperviseAgent.expandedHome("~/.config/talos/app", userHome: home) == "/home/alex/.config/talos/app")
    #expect(SuperviseAgent.expandedHome("~", userHome: home) == "/home/alex")
    #expect(SuperviseAgent.expandedHome("/home/alex/talos/./app/", userHome: home) == "/home/alex/talos/app")
  }

  @Test("outside Advanced it is one plain line with no engineer words; Advanced may name supervise and the pid")
  func words() {
    for s in [SuperviseAgent.State.notLoaded, .idle, .running(pid: 7)] {
      #expect(MacWords.forbiddenWords(in: SuperviseAgent.menuLine(s)).isEmpty)
    }
    #expect(SuperviseAgent.menuLine(.running(pid: 7)) == "Background helper: running")
    #expect(SuperviseAgent.advancedLine(.running(pid: 7)) == "supervise: running, pid 7")
  }

  @Test("the install command is the TS one, and `off` is the seam for reset")
  func commands() {
    // --app: the TS install refuses a home that is not the app's own; never --replace (moving the helper is the owner's command)
    #expect(SuperviseAgent.installArguments == ["supervise", "launchd", "install", "--app"])
    #expect(!SuperviseAgent.installArguments.contains("--replace"))
    #expect(SuperviseAgent.offArguments == ["supervise", "launchd", "off"])
  }

  private func object(_ c: SuperviseAgent.SettingsChange) throws -> [String: Any] {
    guard case .write(let d) = c else { Issue.record("expected a write"); return [:] }
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }

  @Test("a missing file gets agent_dir (absolute, from desktop.json's folder) and claude_path auto")
  func missing() throws {
    let o = try object(SuperviseAgent.settings(existing: nil, agentDir: "~/talos-agent", userHome: home))
    #expect(o["agent_dir"] as? String == "/home/alex/talos-agent")
    #expect(o["claude_path"] as? String == "auto")
    #expect(o.keys.sorted() == ["agent_dir", "claude_path"])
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

  @Test("a hand-set claude_path is never replaced, even with agent_dir already right: nothing is written")
  func handSetClaudePath() {
    let text = Data(#"{"agent_dir":"/home/alex/talos-agent","claude_path":"/opt/claude/bin/claude"}"#.utf8)
    #expect(SuperviseAgent.settings(existing: text, agentDir: "/home/alex/talos-agent", userHome: home) == .none)
  }

  @Test("a claude_path that is not a string (or null) is filled with auto; a string, even an empty one, is the owner's")
  func claudeNotAString() throws {
    for bad in ["5", "null", "[\"a\"]", "{}"] {
      let text = Data(#"{"agent_dir":"/home/alex/talos-agent","claude_path":\#(bad)}"#.utf8)
      let o = try object(SuperviseAgent.settings(existing: text, agentDir: "/home/alex/talos-agent", userHome: home))
      #expect(o["claude_path"] as? String == "auto", "claude_path \(bad)")
    }
    let empty = Data(#"{"agent_dir":"/home/alex/talos-agent","claude_path":""}"#.utf8)
    #expect(SuperviseAgent.settings(existing: empty, agentDir: "/home/alex/talos-agent", userHome: home) == .none)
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
