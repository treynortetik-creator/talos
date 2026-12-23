import Foundation
import Testing
@testable import TalosDesktopCore

/// A thread's "compact at" setting (`session_opts.compact_window`): read from the config the way the bridge reads it, put in the
/// session's environment as CLAUDE_CODE_AUTO_COMPACT_WINDOW, part of the launch spec hash, and a live change that restarts the session.
/// The TypeScript side is apps/bridge/src/supervisor/compact-window.ts; swift-parity.test.ts holds the name and the range equal.
@Suite("Compact window")
struct CompactWindowTests {
  static let name = "CLAUDE_CODE_AUTO_COMPACT_WINDOW"
  let sid = "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41"

  func inputs(_ window: Int?, base: [String: String] = ["PATH": "/usr/bin:/bin", "HOME": "/home/example"]) -> WorkerSpec.Inputs {
    var i = WorkerSpec.Inputs(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: base, talosHome: "/home/example/.talos",
      agentDir: "/home/example/agent", permissionHook: testHook, permissionFlag: "--dangerously-skip-permissions",
      sessionId: sid, resume: false, nonce: "n0nce-0123456789abcdef")
    i.compactWindow = window
    return i
  }

  // MARK: the environment

  // MARK: the --settings env (it outranks the owner's user settings env)

  func settingsEnv(_ s: WorkerSpec) -> [String: Any]? {
    (jsonObject(s.settingsJSON) ?? [:])["env"] as? [String: Any]
  }

  @Test func aSetValueIsInTheSettingsEnvOverTheOwnersAndTheSpecValidates() throws {
    let s = try WorkerSpec.build(inputs(400_000, base: ["PATH": "/usr/bin:/bin", Self.name: "850000"]))
    #expect(settingsEnv(s)?[Self.name] as? String == "400000")
    try s.validate()
  }

  @Test func validateAllowsTheKeyWithTheSpecsValueAndRefusesAnyOther() throws {
    let s = try WorkerSpec.build(inputs(400_000))
    func with(_ v: String) -> WorkerSpec {
      var obj = jsonObject(s.settingsJSON) ?? [:]
      var env = obj["env"] as? [String: Any] ?? [:]
      env[Self.name] = v
      obj["env"] = env
      var out = s
      out.settingsJSON = String(decoding: (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
      return out
    }
    try with("400000").validate()
    #expect(throws: WorkerSpec.BuildError.self) { try with("850000").validate() }
    #expect(throws: WorkerSpec.BuildError.self) { try with("400k").validate() }
  }

  // MARK: the launch spec hash

  // MARK: the config

  func settings(_ opts: String, extra: String = "") -> ThreadSessionSettings? {
    let cfg = """
      {"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},
       {"id":"trip","kind":"fixed","session":"dedicated","session_opts":\(opts)}\(extra)]}
      """
    return DedicatedSettings.parse(Data(cfg.utf8)).threads["trip"]
  }

  @Test func aBadValueIsUnsetAndCostsNoOtherField() {
    for bad in ["5", "99999", "1000001", "400000.5", "\"400000\"", "\"auto\"", "true", "[]", "{}"] {
      let s = settings(#"{"cwd":"/home/alex/trip","model":"sonnet","idle_park_min":90,"compact_window":\#(bad)}"#)
      #expect(s?.compactWindow == nil, "\(bad)")
      #expect(s?.cwd == "/home/alex/trip" && s?.model == "sonnet" && s?.idleParkMin == 90, "\(bad)")
    }
  }

  @Test func aSubThreadHasItsOwnAndNeverItsParents() {
    let cfg = """
      {"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},
       {"id":"p","kind":"fixed","session":"dedicated","session_opts":{"cwd":"/home/alex/p","compact_window":400000}},
       {"id":"s","kind":"fixed","session":"dedicated","parent_id":"p"},
       {"id":"s2","kind":"fixed","session":"dedicated","parent_id":"p","session_opts":{"compact_window":200000}}]}
      """
    let t = DedicatedSettings.parse(Data(cfg.utf8)).threads
    #expect(t["p"]?.compactWindow == 400_000)
    #expect(t["s"]?.compactWindow == nil)
    #expect(t["s2"]?.compactWindow == 200_000)
  }

  // MARK: a live change

  func launched(_ w: Int?) -> WorkersFile.Launched {
    .init(cwd: "/home/example/trip", model: "inherit", effort: nil, mcp_allow: nil, compact_window: w)
  }
  func wanted(_ w: Int?) -> LaunchChange.Signature {
    .init(cwd: "/home/example/trip", model: "inherit", effort: nil, mcpAllow: nil, compactWindow: w)
  }

  @Test func aChangeRestartsAndNamesIt() {
    #expect(LaunchChange.compare(launched: launched(nil), wanted: wanted(400_000)) == .restart(wanted: wanted(400_000), changed: ["compact_window"]))
    #expect(LaunchChange.compare(launched: launched(400_000), wanted: wanted(300_000)) == .restart(wanted: wanted(300_000), changed: ["compact_window"]))
    #expect(LaunchChange.compare(launched: launched(400_000), wanted: wanted(nil)) == .restart(wanted: wanted(nil), changed: ["compact_window"]))
  }

}
