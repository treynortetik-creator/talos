import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Always allow rules: thread settings")
struct WorkerAlwaysRulesTests {
  static func fixture() throws -> Data {
    let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    return try Data(contentsOf: tests.appendingPathComponent("Fixtures/always-allow-rules.json"))
  }

  static func lists() throws -> [[String: Any]] {
    try #require((JSONSerialization.jsonObject(with: fixture()) as? [String: Any])?["lists"] as? [[String: Any]])
  }

  func home(config: String?, tripwire: String?) throws -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("talos-always-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    try config?.write(toFile: d + "/config.json", atomically: true, encoding: .utf8)
    try tripwire?.write(toFile: d + "/tripwire.json", atomically: true, encoding: .utf8)
    return d
  }

  func text(_ v: Any) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: v), as: UTF8.self) }

  // MARK: parity with the bridge

  @Test func theSharedListsGiveTheRulesTheBridgeGives() throws {
    let lists = try Self.lists()
    for c in lists {
      let name = try #require(c["name"] as? String)
      let d = try home(config: text(try #require(c["config"])), tripwire: text(try #require(c["tripwire"])))
      defer { try? FileManager.default.removeItem(atPath: d) }
      let got = WorkerAlwaysRules.rules(talosHome: d, threadId: try #require(c["thread"] as? String))
      let want = try #require(c["expect"] as? [String])
      #expect(got.map { Array($0.utf8) } == want.map { Array($0.utf8) }, "\(name): \(got)")
    }
  }

  // MARK: the session's settings

  func inputs(_ rules: [String], talosHome: String = "/home/alex/.talos", state: Bool = false) -> WorkerSpec.Inputs {
    let hook = state
      ? WorkerHook.Installed(
        script: testHook.script, python: testHook.python,
        stateBytes: ["thread-state.py": Data("s".utf8), "compaction-guard.py": Data("g".utf8)])
      : testHook
    var i = WorkerSpec.Inputs(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"],
      talosHome: talosHome, agentDir: "/home/alex/agent", permissionHook: hook, permissionFlag: "--dangerously-skip-permissions",
      sessionId: "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41", resume: false, nonce: "n0nce-0123456789abcdef")
    i.alwaysAllow = rules
    return i
  }

  func rewritten(_ spec: WorkerSpec, allow: Any) throws -> WorkerSpec {
    var settings = try #require(jsonObject(spec.settingsJSON))
    var perms = try #require(settings["permissions"] as? [String: Any])
    perms["allow"] = allow
    settings["permissions"] = perms
    var out = spec
    out.settingsJSON = String(
      decoding: try JSONSerialization.data(withJSONObject: settings, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
    return out
  }

  @Test func validateTakesExactlyTheRulesTheSupervisorWroteAndNoOther() throws {
    let stored = ["Bash(git status)", "Bash(echo \u{00e9})"], expected = stored + WorkerSpec.noteTools
    let spec = try WorkerSpec.build(inputs(stored))
    try spec.validate(allow: expected)
    let wrong: [Any] = [
      expected + ["Bash"], [expected[0]], [expected[0], "Bash(echo e\u{0301})"], "Bash", [expected[0], 1] as [Any],
    ]
    for w in wrong {
      let changed = try rewritten(spec, allow: w)
      #expect(throws: WorkerSpec.BuildError.self, "\(w)") { try changed.validate(allow: expected) }
    }
  }
}

@Suite("Always allow rules: Main's launch")
struct MainAlwaysRulesTests {
  static let stored: [(String, String, String)] = [
    ("Bash", "git status", "main"), ("Bash", "echo (hi)", "main"), ("Read", "/src/**", "main"),
    ("Bash", "ls trip", "trip"),
  ]

  func home(
    _ stored: [(String, String, String)] = stored, granted: [(String, String, String)] = stored, guards: String? = nil
  ) throws -> String {
    let list = stored.map { #"{"tool":"\#($0.0)","content":"\#($0.1)","scope":"\#($0.2)","added_at":"2026-01-02T03:04:05Z"}"# }
    let hashes = granted.map { g -> String in
      let json = #"{"content":"\#(g.1)","scope":"\#(g.2)","tool":"\#(g.0)"}"#
      return "\"" + SHA256.hash(data: Data(json.utf8)).map { String(format: "%02x", $0) }.joined() + "\""
    }
    let d = try WorkerAlwaysRulesTests().home(
      config: #"{"always_allow_tools":[\#(list.joined(separator: ","))]}"#,
      tripwire: #"{"granted_tools":[\#(hashes.joined(separator: ","))]}"#)
    if let guards {
      try FileManager.default.createDirectory(atPath: d + "/guards", withIntermediateDirectories: true)
      try guards.write(toFile: d + "/guards/settings.json", atomically: true, encoding: .utf8)
    }
    return d
  }

  func allowedFlags(_ args: [String]) -> [String]? {
    guard let i = args.firstIndex(of: "--allowedTools") else { return nil }
    return Array(args[(i + 1)...].prefix { !$0.hasPrefix("--") })
  }

  @Test func anUngrantedOrEditedListAddsNone() throws {
    let d = try home([("Bash", "git push:*", "main")], granted: [("Bash", "git status", "main")])
    defer { try? FileManager.default.removeItem(atPath: d) }
    let r = GuardsSettings.applyingToMain(to: ["--x"], talosHome: d)
    #expect(r.args.count == 3 && r.args[0] == "--settings" && r.args[2] == "--x", "\(r.args)")
    // the deny and the quiet-notice keys (issue 1439), and no allow rule
    let inline = r.args.count == 3 ? SettingsJSON.object(Data(r.args[1].utf8)) : nil
    #expect(inline?["permissions"] == nil && inline?["deniedMcpServers"] != nil, "\(r.args)")
    let own = GuardsSettings.applyingToMain(to: ["--settings", "/home/alex/mine.json"], talosHome: d)
    #expect(allowedFlags(own.args) == nil, "\(own.args)")
  }

  @Test func guardsWhoseAllowIsNotAListOfRulesKeepTheirDenyAndTakeNoStoredRule() throws {
    for odd in [#""Bash(ls)""#, #"["Bash(ls)",1]"#] {
      let d = try home(guards: #"{"permissions":{"allow":\#(odd),"deny":["Bash(rm:*)"]}}"#)
      defer { try? FileManager.default.removeItem(atPath: d) }
      let r = GuardsSettings.applyingToMain(to: ["--x"], talosHome: d)
      let launch = GuardsSettings.mainLaunchPath(talosHome: d)
      #expect(r.args == ["--settings", launch, "--x"] && r.refusal == nil, "\(r.args)")
      let written = try #require(FileManager.default.contents(atPath: launch))
      #expect(!String(decoding: written, as: UTF8.self).contains("git status"))
      #expect(((SettingsJSON.object(written)?["permissions"]) as? [String: Any])?["deny"] as? [String] == ["Bash(rm:*)", NyxEntry.deny])
    }
  }
}
