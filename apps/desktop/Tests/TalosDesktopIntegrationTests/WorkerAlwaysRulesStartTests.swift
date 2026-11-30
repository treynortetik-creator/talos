import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// "Always allow" through the real start (WorkerManager on a private tmux server, the fake claude, a fake HOME and Talos home):
/// config.json and tripwire.json are read at the start, and the settings written for the session carry the thread's granted rules.
@Suite("Always allow rules: launch", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerAlwaysRulesStartTests {
  /// The grant as the bridge records it: the hash of the rule's canonical JSON.
  func grant(_ content: String, scope: String) -> String {
    let json = #"{"content":"\#(content)","scope":"\#(scope)","tool":"Bash"}"#
    return SHA256.hash(data: Data(json.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// Starts `trip` with the stored `(content, scope)` rules, `granted` of them in tripwire.json; gives back the allow list on disk.
  func launch(stored: [(String, String)], granted: [(String, String)]) throws -> [String] {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    try r.fenceWorld()
    let list = stored.map { #"{"tool":"Bash","content":"\#($0.0)","scope":"\#($0.1)","added_at":"2026-01-02T03:04:05Z"}"# }
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"Trip","kind":"fixed","session":"dedicated","session_opts":{}}],"always_allow_tools":[\(list.joined(separator: ","))]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    let hashes = granted.map { "\"" + grant($0.0, scope: $0.1) + "\"" }
    try #"{"granted_tools":[\#(hashes.joined(separator: ","))]}"#
      .write(toFile: r.talosHome + "/tripwire.json", atomically: true, encoding: .utf8)
    r.manager(busyWindow: 0.5)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(r.entry("trip")?.error == nil)
    return ((r.settingsOnDisk["permissions"] as? [String: Any])?["allow"] as? [String]) ?? []
  }

  @Test func aStartCarriesTheThreadsGrantedRulesAndNoOthers() throws {
    let all = [("git status", "trip"), ("ls other", "other"), ("ls main", "main"), ("never granted", "trip")]
    let allow = try launch(stored: all, granted: Array(all.prefix(3)))
    #expect(allow.contains("Bash(git status)"), "\(allow)")
    #expect(allow.filter { $0.hasPrefix("Bash(") } == ["Bash(git status)"], "\(allow)")
  }

  @Test func anEditedListStartsWithNone() throws {
    let allow = try launch(stored: [("git push:*", "trip")], granted: [("git status", "trip")])
    #expect(allow.filter { $0.hasPrefix("Bash(") }.isEmpty, "\(allow)")
  }

  /// Main's real start (the real supervisor, a real pty, the fake claude logging its argv), without the guards.
  @Test func mainsStartCarriesItsGrantedRulesAndNoThreads() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { c in
      c.args = ["--dangerously-skip-permissions"]
      c.talosAppCommand = [Rig.fixtures + "/talos-app"]
    }
    defer { r.teardown() }
    let stored = [("git status", "main"), ("ls other", "trip"), ("never granted", "main")]
    let list = stored.map { #"{"tool":"Bash","content":"\#($0.0)","scope":"\#($0.1)","added_at":"2026-01-02T03:04:05Z"}"# }
    try #"{"always_allow_tools":[\#(list.joined(separator: ","))]}"#
      .write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    let hashes = stored.prefix(2).map { "\"" + grant($0.0, scope: $0.1) + "\"" }
    try #"{"granted_tools":[\#(hashes.joined(separator: ","))]}"#
      .write(toFile: r.talosHome + "/tripwire.json", atomically: true, encoding: .utf8)
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), starts \(r.starts)")
    let start = try #require(r.starts.last)
    #expect(start.contains(#""permissions":{"allow":["Bash(git status)"]}"#), "\(start)")
    #expect(!start.contains("ls other") && !start.contains("never granted"), "\(start)")
  }
}
