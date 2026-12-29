import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Update check report (core)")
struct UpdateCheckTests {
  static let argv = ["/usr/local/bin/claude", "--settings", "/home/alex/.talos/workers/trip/settings.json", "--model", "opus"]
  static let base = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"]
  static let env = base.merging(["TALOS_APP_WORKER_THREAD": "trip", "TALOS_APP_WORKER_NONCE": "n"]) { _, b in b }
  static let files: [String: Data?] = ["settings.json": Data("{}".utf8), "permission-hook": Data("print(1)".utf8)]

  static func parts(prompt: String?, token: String? = nil, model: String = "opus") -> LaunchSpecHash.Parts {
    var a = argv
    a[a.count - 1] = model
    if let prompt { a += ["--append-system-prompt", prompt] }
    return .init(argv: a + ["--resume", "11111111-2222-4333-8444-555555555555"], env: env, baseEnv: base, files: files, token: token)
  }

  static func current(_ p: LaunchSpecHash.Parts) -> UpdateCheck.Current {
    .spec(p.hash, instructions: p.instructionsHash, specWith: { p.hash(instructionsHash: $0) })
  }

  static func record(_ p: LaunchSpecHash.Parts, instructions: Bool = true) -> WorkersFile.Launched {
    .init(
      cwd: "/home/alex/proj", model: "opus", effort: nil, mcp_allow: nil, spec_hash: p.hash,
      instructions_hash: instructions ? p.instructionsHash : nil)
  }

  // MARK: classify

  @Test func eachStateFromItsCase() throws {
    let was = Self.parts(prompt: "old text")
    let rec = Self.record(was)
    let C = UpdateCheck.self
    #expect(C.classify(Self.current(was), launched: rec, busy: false, startedInAgentFolder: false) == .unchanged)
    #expect(C.classify(Self.current(Self.parts(prompt: "new text")), launched: rec, busy: false, startedInAgentFolder: false) == .instructionsChanged)
    #expect(C.classify(Self.current(Self.parts(prompt: "new text", model: "x")), launched: rec, busy: false, startedInAgentFolder: false) == .specChanged, "both")
    #expect(C.classify(Self.current(Self.parts(prompt: "new text")), launched: rec, busy: true, startedInAgentFolder: false) == .busy)
    #expect(C.classify(Self.current(was), launched: nil, busy: false, startedInAgentFolder: false) == .noRecord)
    #expect(C.classify(.refused, launched: rec, busy: false, startedInAgentFolder: false) == .unknown)
    // an update already tried for this spec: nothing to do, as the queue reads it
    var tried = rec
    let now = Self.parts(prompt: "old text", model: "x")
    tried.update_tried_hash = now.hash
    #expect(C.classify(Self.current(now), launched: tried, busy: false, startedInAgentFolder: false) == .unchanged)
    // a record from before instructions_hash: an instruction edit cannot be told apart, so it is a spec change
    #expect(C.classify(Self.current(Self.parts(prompt: "new text")), launched: Self.record(was, instructions: false), busy: false, startedInAgentFolder: false) == .specChanged)
  }
}
