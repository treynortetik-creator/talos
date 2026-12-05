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

  @Test func okIsJoined() {
    #expect(parse(#"{"ok":true,"host":"relay.example.com","fp":"\#(Self.fp)"}"#) == .joined(host: "relay.example.com", fp: Self.fp))
    #expect(parse(#"{"ok":true,"host":"relay.example.com:8443","fp":"x"}"#) == .joined(host: "relay.example.com:8443", fp: "x"))
  }

  @Test func theAnswerIsTheLastLine() {
    #expect(parse("warming up\n{\"ok\":true,\"host\":\"relay.example.com\",\"fp\":\"x\"}\n") == .joined(host: "relay.example.com", fp: "x"))
    #expect(parse("{\"ok\":false,\"why\":\"Old.\"}\n{\"ok\":true,\"host\":\"relay.example.com\",\"fp\":\"x\"}") == .joined(host: "relay.example.com", fp: "x"))
  }

  @Test func aNoIsItsOwnSentence() {
    let why = "This invite has expired. Ask the person who sent it for a new one."
    #expect(parse(#"{"ok":false,"why":"\#(why)"}"#, status: 1) == .refused(why: why))
    #expect(parse(#"{"ok":false,"why":"\#(why)"}"#, status: 2) == .unreadable)  // exit 2 is a usage error: its words are for a developer
  }

  @Test func aServerThatIsAnAddressOrOneWordOrHasAnUnderscoreIsStillThisMacsServer() {
    for h in ["100.64.1.2", "100.64.1.2:8443", "talos", "my_relay.example.com", "[::1]:8080", "localhost:8080", "127.0.0.1"] {
      #expect(parse(#"{"ok":true,"host":"\#(h)","fp":"x"}"#) == .joined(host: h, fp: "x"), Comment(rawValue: h))
      let why = "This Mac is already connected to \(h). Switching disconnects it."
      #expect(
        parse(#"{"ok":false,"need":"replace","current_host":"\#(h)","why":"\#(why)"}"#, status: 1) == .needsReplace(currentHost: h, why: why),
        Comment(rawValue: h))
    }
    for h in ["Relay.Example.com", "a b", "a/b", "x:y@z", "relay.example.com#c=x", ""] {
      #expect(parse(#"{"ok":true,"host":"\#(h)","fp":"x"}"#) == .unreadable, Comment(rawValue: h))
    }
  }

  @Test func switchingNeedsTheOwnersYes() {
    let why = "This Mac is already connected to a.example.com. Switching it to b.example.com disconnects it from there."
    let json = #"{"ok":false,"need":"replace","current_host":"a.example.com","why":"\#(why)"}"#
    #expect(parse(json, status: 1) == .needsReplace(currentHost: "a.example.com", why: why))
    #expect(parse(#"{"ok":false,"need":"replace","why":"x"}"#, status: 1) == .unreadable)  // no current host: not the promised shape
  }

  @Test func eachNeedIsItsOwnOutcomeWithTheCommandsSentence() {
    func refused(_ need: String, _ why: String) -> JoinOutcome { parse(#"{"ok":false,"need":"\#(need)","why":"\#(why)"}"#, status: 1) }
    #expect(refused("discard_unfinished", "A change didn't finish.") == .needsDiscard(why: "A change didn't finish."))
    #expect(refused("undo", "Undo the last server change.") == .needsUndo(why: "Undo the last server change."))
    #expect(refused("rejoin", "Join again with a new invite.") == .needsRejoin(why: "Join again with a new invite."))
    #expect(refused("replace", "x") == .unreadable)  // replace without its current host is not the promised shape
  }

  @Test func anUnknownNeedShowsItsSentenceNeverABlankScreen() {
    #expect(parse(#"{"ok":false,"need":"something_new","why":"A newer command says no."}"#, status: 1) == .unknownNeed(why: "A newer command says no."))
    #expect(parse(#"{"ok":false,"need":7,"why":"Odd."}"#, status: 1) == .unknownNeed(why: "Odd."))
    #expect(parse(#"{"ok":false,"need":null,"why":"Odd."}"#, status: 1) == .unknownNeed(why: "Odd."))
    // a need with no sentence has nothing to show: not the promised shape
    #expect(parse(#"{"ok":false,"need":"something_new"}"#, status: 1) == .unreadable)
  }

  @Test func theUnfinishedSentenceWithNoNeedStillMeansRunTheUndo() {
    // a need always wins over the sentence: the same words with a need are that need's screen
    #expect(parse(#"{"ok":false,"need":"discard_unfinished","why":"A change to this Mac's server didn't finish. Open Talos to finish it."}"#, status: 1)
      == .needsDiscard(why: "A change to this Mac's server didn't finish. Open Talos to finish it."))
  }

  @Test func anUnfinishedChangeAsksForTheUndo() {
    #expect(parse(#"{"ok":false,"why":"A change to this Mac's server didn't finish. Open Talos to finish it."}"#, status: 1) == .unfinished)
  }

  @Test func aSlowCommandIsTimedOutWhateverItPrinted() {
    #expect(parse(#"{"ok":true,"host":"relay.example.com","fp":"x"}"#, timedOut: true) == .timedOut)
    #expect(parse("", status: -1, timedOut: true) == .timedOut)
  }

  @Test func garbageIsUnreadableNeverShown() {
    for g in [
      "", "Error: something\n    at foo (/x/y.js:1:2)", "{not json", "[1,2]", "null", #"{"ok":"yes"}"#, #"{"ok":true}"#, #"{"ok":true,"host":""}"#,
      #"{"ok":true,"host":"https://relay.example.com/join#c=AbCdEfGhIjKlMnOpQrSt_-"}"#, #"{"ok":true,"host":"not a host"}"#, #"{"ok":false}"#,
      #"{"ok":false,"why":""}"#, #"{"ok":false,"why":"a\nb"}"#, #"{"ok":false,"why":"\#(String(repeating: "x", count: 400))"}"#,
    ] {
      let status: Int32 = g.contains("\"ok\":true") ? 0 : 1
      #expect(parse(g, status: status) == .unreadable, Comment(rawValue: g))
    }
  }

  @Test func theAnswerMustAgreeWithTheExitCode() {
    #expect(parse(#"{"ok":true,"host":"relay.example.com","fp":"x"}"#, status: 1) == .unreadable)
    #expect(parse(#"{"ok":false,"why":"No."}"#, status: 0) == .unreadable)
  }

  @Test func aCommandThatCouldNotStart() {
    #expect(parse("", status: 127) == .cannotRun)
    #expect(parse("", status: 1) == .unreadable)
  }

  @Test func aCodeInTheSentenceIsRemoved() {
    let code = JoinInviteTests.code
    let o = JoinOutcome.parse(status: 1, timedOut: false, stdout: #"{"ok":false,"why":"Bad code \#(code) here."}"#, secrets: [code])
    guard case .refused(let why) = o else { Issue.record("not refused: \(o)"); return }
    #expect(!why.contains(code))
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
    #expect(JoinCopy.timedOut.contains("wait a few minutes"))  // the command's lock can stay for a while after a timeout
  }
}
