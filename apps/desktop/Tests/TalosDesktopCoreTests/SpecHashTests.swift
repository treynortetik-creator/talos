import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Restart on update: spec hash")
struct SpecHashTests {
  static let argv = ["/usr/local/bin/claude", "--settings", "/home/alex/.talos/workers/trip/settings.json", "--name", "talos-trip"]
  static let base = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex", "LANG": "en_US.UTF-8"]
  static func env(nonce: String = "aa") -> [String: String] {
    base.merging(["TALOS_APP_WORKER_THREAD": "trip", "TALOS_APP_HOME": "/home/alex/.talos", "TALOS_APP_WORKER_NONCE": nonce]) { _, b in b }
  }
  static let files: [String: Data?] = ["settings.json": Data("{}".utf8), "permission-hook": Data("print(1)".utf8), "mcp.json": nil]

  static func hash(
    argv: [String] = argv, env: [String: String] = env(), base: [String: String] = base, files: [String: Data?] = files, token: String? = nil
  ) -> String? {
    LaunchSpecHash.hash(argv: argv, env: env, baseEnv: base, files: files, token: token)
  }

  @Test func theNonceAndTheSessionIdInEitherFormAreNotInIt() throws {
    let a = try #require(Self.hash())
    #expect(Self.hash(env: Self.env(nonce: "bb")) == a)
    for session in [
      ["--resume", "11111111-2222-4333-8444-555555555555"], ["--session-id", "aaaaaaaa-2222-4333-8444-555555555555"], ["-r", "x"],
      ["--resume=11111111-2222-4333-8444-555555555555"], ["--session-id=x"],
    ] {
      #expect(Self.hash(argv: Self.argv + session) == a, "\(session)")
    }
    #expect(LaunchSpecHash.argvWithoutSession(["c", "--resume", "id", "--model", "x", "--session-id=y"]) == ["c", "--model", "x"])
  }

  @Test func theModelTheHookBytesTheSettingsAndTheStripRuleEachChangeIt() throws {
    let a = try #require(Self.hash())
    #expect(Self.hash(argv: Self.argv + ["--model", "opus"]) != a)
    var hook = Self.files
    hook["permission-hook"] = Data("print(2)".utf8)
    #expect(Self.hash(files: hook) != a)
    var settings = Self.files
    settings["settings.json"] = Data("{\"a\":1}".utf8)
    #expect(Self.hash(files: settings) != a)
    var helper = Self.files
    helper["permission-hook-helper"] = Data("x".utf8)
    #expect(Self.hash(files: helper) != a)
    let spec = LaunchSpecHash.spec(argv: Self.argv, env: Self.env(), baseEnv: Self.base, files: Self.files)
    let other = LaunchSpecHash.spec(argv: Self.argv, env: Self.env(), baseEnv: Self.base, files: Self.files, stripRules: WorkerEnvStripRules.text + " ")
    #expect(try SpecHash.hash(spec) == a)
    #expect(try SpecHash.hash(other) != a)
  }
}
