import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The owner's stored "Always allow" tool rules in a thread session's settings (`permissions.allow`). The vectors in
/// Fixtures/always-allow-rules.json are the ones apps/bridge/test/always-allow-rules-parity.test.ts runs against the bridge.
@Suite("Always allow rules: thread settings")
struct WorkerAlwaysRulesTests {
  struct Vectors: Decodable {
    struct Rule: Decodable {
      var tool: String
      var content: String
      var rule: String?
    }
    var strings: [Rule]
  }

  static func fixture() throws -> Data {
    let tests = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    return try Data(contentsOf: tests.appendingPathComponent("Fixtures/always-allow-rules.json"))
  }

  static func lists() throws -> [[String: Any]] {
    try #require((JSONSerialization.jsonObject(with: fixture()) as? [String: Any])?["lists"] as? [[String: Any]])
  }

  /// A made-up Talos home holding `config` and `tripwire` as given (nil: the file is not there).
  func home(config: String?, tripwire: String?) throws -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("talos-always-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    try config?.write(toFile: d + "/config.json", atomically: true, encoding: .utf8)
    try tripwire?.write(toFile: d + "/tripwire.json", atomically: true, encoding: .utf8)
    return d
  }

  func text(_ v: Any) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: v), as: UTF8.self) }

  // MARK: parity with the bridge

  @Test func eachRuleIsWrittenAsTheBridgeWritesIt() throws {
    let v = try JSONDecoder().decode(Vectors.self, from: Self.fixture())
    #expect(v.strings.count >= 15)
    for r in v.strings {
      let got = WorkerAlwaysRules.ruleString(tool: r.tool, content: r.content)
      // by bytes: Swift's `==` calls two spellings of one letter equal, and Claude Code does not
      #expect(got.map { Array($0.utf8) } == r.rule.map { Array($0.utf8) }, "\(r.tool) \(r.content.debugDescription)")
    }
  }

  @Test func theSharedListsGiveTheRulesTheBridgeGives() throws {
    let lists = try Self.lists()
    #expect(lists.count >= 11)
    for c in lists {
      let name = try #require(c["name"] as? String)
      let d = try home(config: text(try #require(c["config"])), tripwire: text(try #require(c["tripwire"])))
      defer { try? FileManager.default.removeItem(atPath: d) }
      let got = WorkerAlwaysRules.rules(talosHome: d, threadId: try #require(c["thread"] as? String))
      let want = try #require(c["expect"] as? [String])
      #expect(got.map { Array($0.utf8) } == want.map { Array($0.utf8) }, "\(name): \(got)")
    }
  }

  @Test func aFileThatIsMissingOrCannotBeReadGivesNoRules() throws {
    let c = try #require(try Self.lists().first)
    let config = try text(try #require(c["config"]))
    let tripwire = try text(try #require(c["tripwire"]))
    let broken: [(String?, String?)] = [(nil, tripwire), (config, nil), ("{", tripwire), (config, "{"), ("[]", tripwire), (config, "[]")]
    for (a, b) in broken {
      let d = try home(config: a, tripwire: b)
      defer { try? FileManager.default.removeItem(atPath: d) }
      #expect(WorkerAlwaysRules.rules(talosHome: d, threadId: "trip") == [], "\(a ?? "no config") | \(b ?? "no tripwire")")
    }
    let whole = try home(config: config, tripwire: tripwire)
    defer { try? FileManager.default.removeItem(atPath: whole) }
    #expect(!WorkerAlwaysRules.rules(talosHome: whole, threadId: "trip").isEmpty)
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

  func allow(_ s: WorkerSpec) -> [String]? { (jsonObject(s.settingsJSON)?["permissions"] as? [String: Any])?["allow"] as? [String] }

  /// `spec` with its `permissions.allow` replaced.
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

  @Test func theThreadsRulesLandInPermissionsAllow() throws {
    let s = try WorkerSpec.build(inputs(["Bash(git status)", "Bash(echo \\(hi\\))"]))
    #expect(allow(s) == ["Bash(git status)", "Bash(echo \\(hi\\))"])
  }

  @Test func withNoRulesTheSettingsCarryNoAllowList() throws {
    #expect(allow(try WorkerSpec.build(inputs([]))) == nil)
  }

  @Test func theyJoinTheStateFilesOwnRules() throws {
    let own = WorkerHook.stateAllowRules(agentDir: "/home/alex/agent", threadId: "trip")
    let s = try WorkerSpec.build(inputs(["Bash(git status)"], state: true))
    #expect(allow(s) == own + ["Bash(git status)"])
  }

  @Test func theyJoinTheGuardsAllowRulesAndAnAllowThatIsNotAListRefusesTheStart() throws {
    func guards(_ permissions: String) throws -> String {
      let d = try home(config: nil, tripwire: nil)
      try FileManager.default.createDirectory(atPath: d + "/guards", withIntermediateDirectories: true)
      try #"{"permissions":\#(permissions)}"#.write(toFile: d + "/guards/settings.json", atomically: true, encoding: .utf8)
      return d
    }
    let listed = try guards(#"{"allow":["Bash(ls)"]}"#)
    let odd = try guards(#"{"allow":"Bash(ls)"}"#)
    defer { for d in [listed, odd] { try? FileManager.default.removeItem(atPath: d) } }
    #expect(allow(try WorkerSpec.build(inputs(["Bash(git status)"], talosHome: listed))) == ["Bash(ls)", "Bash(git status)"])
    #expect(throws: WorkerSpec.BuildError.fenceUnmergeable) { try WorkerSpec.build(inputs(["Bash(git status)"], talosHome: odd)) }
  }

  @Test func validateTakesExactlyTheRulesTheSupervisorWroteAndNoOther() throws {
    let expected = ["Bash(git status)", "Bash(echo \u{00e9})"]
    let spec = try WorkerSpec.build(inputs(expected))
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

/// The `main` scope's stored rules in Main's launch (`GuardsSettings.applyingToMain`), as apps/bridge/src/guards/main-launch.ts
/// writes them.
@Suite("Always allow rules: Main's launch")
struct MainAlwaysRulesTests {
  static let stored: [(String, String, String)] = [
    ("Bash", "git status", "main"), ("Bash", "echo (hi)", "main"), ("Read", "/src/**", "main"),
    ("Bash", "ls trip", "trip"),
  ]

  /// A made-up Talos home holding `stored`, with `granted` of them in tripwire.json, and the guards file when given.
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

  func allow(_ settings: Data?) -> [String]? {
    (settings.flatMap(SettingsJSON.object)?["permissions"] as? [String: Any])?["allow"] as? [String]
  }

  /// The words after `--allowedTools`, up to the next option.
  func allowedFlags(_ args: [String]) -> [String]? {
    guard let i = args.firstIndex(of: "--allowedTools") else { return nil }
    return Array(args[(i + 1)...].prefix { !$0.hasPrefix("--") })
  }

  let inFile = ["Bash(git status)", "Bash(echo \\(hi\\))"]
  /// As flags a single-`/` file rule means the project and goes in; a rule with a bracket could read back as another and does not.
  let asFlags = ["Bash(git status)", "Read(/src/**)"]

  @Test func withoutTheGuardsTheSettingsTextCarriesMainsRulesAndNoThreads() throws {
    let d = try home()
    defer { try? FileManager.default.removeItem(atPath: d) }
    let r = GuardsSettings.applyingToMain(to: ["--x", "--", "hi"], talosHome: d)
    #expect(r.args.first == "--settings" && Array(r.args.dropFirst(2)) == ["--x", "--", "hi"], "\(r.args)")
    #expect(allow(Data(r.args[1].utf8)) == inFile, "\(r.args)")
    #expect(r.warnings.isEmpty && r.refusal == nil)
  }

  @Test func withTheGuardsTheLaunchFileCarriesThemBesideTheGuardsOwnRules() throws {
    let d = try home(guards: #"{"permissions":{"allow":["Bash(ls)"],"deny":["Bash(rm:*)"]}}"#)
    defer { try? FileManager.default.removeItem(atPath: d) }
    let r = GuardsSettings.applyingToMain(to: ["--x"], talosHome: d)
    let launch = FileManager.default.contents(atPath: GuardsSettings.mainLaunchPath(talosHome: d))
    #expect(allow(launch) == ["Bash(ls)"] + inFile, "\(r.args) \(r.warnings)")
    let perms = launch.flatMap(SettingsJSON.object)?["permissions"] as? [String: Any]
    #expect(perms?["deny"] as? [String] == ["Bash(rm:*)", NyxEntry.deny])
    #expect(r.warnings.isEmpty)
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

  @Test func besideTheOwnersOwnSettingsTheFlagSafeRulesRideAsAllowedTools() throws {
    let d = try home()
    defer { try? FileManager.default.removeItem(atPath: d) }
    let r = GuardsSettings.applyingToMain(to: ["--x", "--settings", "/home/alex/mine.json", "--", "hi"], talosHome: d)
    #expect(
      r.args == ["--x", "--allowedTools"] + asFlags + GuardsSettings.disallowedToolsArgs
        + ["--settings", "/home/alex/mine.json", "--", "hi"], "\(r.args)")
  }

  @Test func aGuardsFileThatCannotBeReadOrALaunchFileThatCannotBeWrittenKeepsTheRulesAsFlags() throws {
    let broken = try home(guards: "{not json")
    let whole = try home(guards: "{}")
    defer { for d in [broken, whole] { try? FileManager.default.removeItem(atPath: d) } }
    struct No: Error {}
    let unreadable = GuardsSettings.applyingToMain(to: ["--x"], talosHome: broken)
    let unwritable = GuardsSettings.applyingToMain(to: ["--x"], talosHome: whole, write: { _, _ in throw No() })
    for (r, d) in [(unreadable, broken), (unwritable, whole)] {
      #expect(r.args == ["--allowedTools"] + asFlags + ["--settings", GuardsSettings.path(talosHome: d), "--x"], "\(r.args)")
      #expect(r.warnings.count == 1 && r.warnings.allSatisfy { $0.hasSuffix(GuardsSettings.notDenied) }, "\(r.warnings)")
    }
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
      #expect(r.warnings.count == 1 && r.warnings[0].contains("Always allow"), "\(r.warnings)")
    }
  }
}
