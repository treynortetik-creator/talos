import Foundation
import Testing
import TalosDesktopCore

@Suite("Review OC3 core")
struct ReviewOC3CoreTests {
  private func spec() throws -> WorkerSpec {
    try WorkerSpec.build(
      .init(
        threadId: "trip", claudePath: "/bin/claude", baseEnv: ["HOME": "/h"], talosHome: "/h/t", agentDir: "/h/a", permissionHook: testHook,
        sessionId: "11111111-2222-4333-8444-555555555555", resume: true, nonce: "n"))
  }

  @Test func FINDING_validateRefusesARealTelegramStateDir() throws {
    var s = try spec()
    s.env["TELEGRAM_STATE_DIR"] = "/h/.claude/channels/telegram"
    #expect(throws: WorkerSpec.BuildError.self) { try s.validate() }
  }

  @Test func FINDING_validateRefusesAGluedPrintFlag() throws {
    var s = try spec()
    s.args.append("-pfoo")
    #expect(throws: WorkerSpec.BuildError.self) { try s.validate() }
  }

  @Test func hostileInputsNeverReachAnOptionPosition() throws {
    for bad in ["--channels", "-p", "--bg", "--print"] {
      #expect(throws: WorkerSpec.BuildError.self) {
        _ = try WorkerSpec.build(
          .init(
            threadId: "trip", claudePath: "/bin/claude", baseEnv: [:], talosHome: "/h/t", agentDir: "/h/a", permissionHook: testHook, model: bad,
            sessionId: "11111111-2222-4333-8444-555555555555", resume: true, nonce: "n"))
      }
      #expect(throws: WorkerSpec.BuildError.self) {
        _ = try WorkerSpec.build(
          .init(
            threadId: "trip", claudePath: "/bin/claude", baseEnv: [:], talosHome: "/h/t", agentDir: "/h/a", permissionHook: testHook, sessionId: bad,
            resume: true, nonce: "n"))
      }
      // the preamble is WORKER.md, the thread's own text: it starts, as a value that cannot read as an option (WorkerCoreTests)
      let s = try WorkerSpec.build(
        .init(
          threadId: "trip", claudePath: "/bin/claude", baseEnv: [:], talosHome: "/h/t", agentDir: "/h/a", permissionHook: testHook,
          sessionId: "11111111-2222-4333-8444-555555555555", resume: true, nonce: "n", preamble: bad))
      #expect(!s.args.contains(bad), "\(bad) landed in an option position")
    }
  }
}
