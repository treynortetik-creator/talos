import Foundation
import Testing

@testable import TalosDesktopCore

/// The command's last line, read into what the screen needs: the exact shapes the CLI prints (apps/bridge/src/join-cli.ts).
@Suite("Join a server: the command's answer")
struct JoinOutcomeTests {
  static let fp = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"

  func parse(_ out: String, status: Int32 = 0, timedOut: Bool = false) -> JoinOutcome {
    JoinOutcome.parse(status: status, timedOut: timedOut, stdout: out)
  }

  @Test func theAnswerMustAgreeWithTheExitCode() {
    #expect(parse(#"{"ok":true,"host":"relay.example.com","fp":"x"}"#, status: 1) == .unreadable)
    #expect(parse(#"{"ok":false,"why":"No."}"#, status: 0) == .unreadable)
  }

  @Test func theCopiedDetailsNeverHoldTheCode() {
    let code = JoinInviteTests.code
    let run = JoinRun.make(
      host: "relay.example.com", status: 1, timedOut: false, stdout: "bad \(code)\nhttps://relay.example.com/join#c=\(code)",
      stderr: "talos-app join --code \(code) failed", secrets: [code])
    #expect(!run.details.contains(code))
    #expect(run.details.contains("relay.example.com"))
    #expect(run.details.contains("Exit code 1"))
    let slow = JoinRun.make(host: "relay.example.com", status: -1, timedOut: true, stdout: "", stderr: "", secrets: [code])
    #expect(slow.outcome == .timedOut)
    #expect(slow.details.contains("took too long"))
  }

  @Test func theRequestForITNamesNoPortWhenTheAddressHasOne() {
    #expect(JoinCopy.forIT("Copy a request for your IT team.", host: "r.example.com:8443") == "Please let this Mac reach r.example.com:8443, WebSocket included.")
  }
}
