import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("LaunchSpec")
struct LaunchSpecTests {
  let home = "/home/example"
  let uuid = "0f1e2d3c-4b5a-4968-8776-655443322110"

  @Test(arguments: [
    "claude; rm -rf /", "claude | tee x", "claude $(whoami)", "claude `id`", "claude > out", "claude < in",
    "claude &", "claude\nrm x", "claude --x $HOME", "claude \"$(id)\"", "claude *", "(claude)", "claude && claude",
    "cd a && cd b && claude", "cd && claude", "echo claude", "", "FOO=1", "claude -p hi", "claude --print",
    "claude --resume not-a-uuid", "claude --resume", "claude 'unterminated",
  ])
  func refusesWhatAShellWouldDoMoreWith(_ cmd: String) {
    #expect(throws: LaunchSpec.ParseError.self) { try LaunchSpec.parse(cmd, home: home) }
  }

  @Test func renderRoundTrips() throws {
    let s = LaunchSpec(
      agentDir: "/tmp/a b", env: ["X": "it's", "Y": "1"], program: "claude",
      args: ["--name", "two words", "--channels", "plugin:t@x"], resumeId: uuid)
    let text = s.render()
    #expect(text.hasPrefix("cd '/tmp/a b' && env -u "))
    #expect(text.contains(" X='it'\\''s' Y=1 claude --name 'two words'"))
    #expect(text.hasSuffix("--resume \(uuid)"))
    #expect(try LaunchSpec.parse(text, home: home) == s)
  }
}

@Suite("ResumeRewrite")
struct ResumeRewriteTests {
  @Test func stripsEverySessionFlagThenAppendsOne() {
    let args = ["--a", "--resume", "x", "-r", "y", "--session-id=z", "--continue", "-c", "--fork-session", "--b"]
    #expect(ResumeRewrite.strip(args) == ["--a", "--b"])
    let id1 = "11111111-2222-4333-8444-555555555551", id2 = "11111111-2222-4333-8444-555555555552"
    #expect(ResumeRewrite.apply(args, .resume(id1)) == ["--a", "--b", "--resume=\(id1)"])
    #expect(ResumeRewrite.apply(args, .newSession(id2)) == ["--a", "--b", "--session-id=\(id2)"])
  }
}
