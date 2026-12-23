import Foundation
import Testing

@testable import TalosDesktopCore

/// The Quick Compose status line and the Send switch, decided in one place. The panel itself is not driven here.
@Suite("Quick Compose: the status line and Send")
struct ComposeStatusTests {
  typealias S = ComposeStatus

  func eval(_ change: (inout S.Inputs) -> Void = { _ in }, event: String? = nil, info: Bool = false) -> S.Result {
    var i = S.Inputs()
    change(&i)
    return S.evaluate(i, event: event, eventIsInfo: info)
  }

  @Test func everyReasonSendIsOffSaysWhy() {
    let gone = eval { $0.threadGone = true }
    #expect(!gone.sendEnabled && gone.line == S.goneLine)
    #expect(gone.line.contains("Your text is kept") && gone.line.contains("Pick a thread"), "it says what to do, not just what happened")
    let long = eval { $0.text = String(repeating: "x", count: 32_001) }
    #expect(!long.sendEnabled && long.line == S.tooLongLine)
    let blank = eval { $0.text = "  \n\t " }
    #expect(!blank.sendEnabled && blank.line == S.emptyLine, "spaces are not a message")
    let none = eval { $0.hasThreads = false }
    #expect(!none.sendEnabled && none.line == S.noThreadsLine)
    let out = eval { $0.sending = true }
    #expect(!out.sendEnabled && out.line == S.sendingLine && out.info, "waiting is not an error")
    #expect(!eval { $0.signedIn = false }.sendEnabled, "signed out shows the sign-in view instead")
  }

  @Test func sendIsNeverOffWithNothingOnScreenWhileSignedIn() {
    for gone in [false, true] {
      for sending in [false, true] {
        for threads in [false, true] {
          for text in ["", "hello", "   ", String(repeating: "x", count: 32_001)] {
            for lost in [false, true] {
              let r = eval {
                $0.threadGone = gone
                $0.sending = sending
                $0.hasThreads = threads
                $0.text = text
                $0.lost = lost
              }
              #expect(r.sendEnabled || !r.line.isEmpty, "gone \(gone) sending \(sending) threads \(threads) text \(text.count) lost \(lost)")
            }
          }
        }
      }
    }
  }

  @Test func aSendThePageDidNotTakeKeepsSayingTheTextIsKeptEvenWhenSendIsOffForAnotherReason() {
    let plain = eval(event: S.notTakenLine)
    #expect(plain.line == S.notTakenLine && plain.sendEnabled)
    let gone = eval({ $0.threadGone = true }, event: S.notTakenLine)
    #expect(gone.line == "\(S.notTakenLine)\n\(S.goneLine)" && !gone.sendEnabled, "both: what happened and why Send is off")
    let both = eval({ $0.lost = true }, event: S.notTakenLine)
    #expect(both.line == "\(S.notTakenLine)\n\(S.lostLine)")
  }

  @Test func aNotTakenAnswerOverAnEmptiedBoxStillSaysItDidNotGoButNotThatTheTextIsKept() {
    // The owner emptied the box while the Send was out and the page then refused it: they must still be told it did not go.
    let empty = eval { $0.text = ""; $0.notTaken = true }
    #expect(empty.line == S.notTakenEmptyLine && empty.sendEnabled && !empty.info)
    #expect(!empty.line.contains("kept"), "there is no text to keep")
    let blank = eval { $0.text = "  \n "; $0.notTaken = true }
    #expect(blank.line == "\(S.notTakenEmptyLine)\n\(S.emptyLine)", "spaces are not text to keep")
    let out = eval { $0.signedIn = false; $0.text = ""; $0.notTaken = true }
    #expect(out.line == S.notTakenEmptyLine && !out.sendEnabled)
    // A lost send is a different thing: the message may have gone, so the warning stands over an empty box, last.
    let both = eval { $0.text = ""; $0.notTaken = true; $0.lost = true }
    #expect(both.line == "\(S.notTakenEmptyLine)\n\(S.lostLine)" && !both.info)
    let bothOut = eval { $0.signedIn = false; $0.text = ""; $0.notTaken = true; $0.lost = true }
    #expect(bothOut.line == "\(S.notTakenEmptyLine)\n\(S.lostLine)")
    // With text in the box the line is unchanged.
    #expect(eval { $0.notTaken = true }.line == S.notTakenLine)
  }

  /// What the panel shows after a refresh: the last action's line, if the refresh keeps it, in front of whatever else is true.
  func afterRefresh(_ event: S.Event?, _ change: (inout S.Inputs) -> Void = { _ in }) -> S.Result {
    var i = S.Inputs()
    change(&i)
    let kept = S.eventKeptThroughRefresh(event, i)
    return S.evaluate(i, event: kept?.line, eventIsInfo: kept?.isInfo ?? false)
  }

  @Test func aRefreshReplacesTheShortLineWhenTheThreadIsGoneOrNoneAreListedOrTheOwnerIsSignedOut() {
    let sent = S.Event(line: "Sent. Your newer text is kept.", isInfo: true)
    let gone = afterRefresh(sent) { $0.threadGone = true }
    #expect(gone.line == S.goneLine && !gone.sendEnabled, "the gone thread wins, and the old line is not kept behind it")
    let none = afterRefresh(S.Event(line: S.pickLine, isInfo: false)) { $0.hasThreads = false }
    #expect(none.line == S.noThreadsLine && !none.sendEnabled)
    let out = afterRefresh(sent) { $0.signedIn = false }
    #expect(out.line == "" && !out.sendEnabled)
    var goneInputs = S.Inputs()
    goneInputs.threadGone = true
    #expect(S.eventKeptThroughRefresh(sent, goneInputs) == nil)
    var noneInputs = S.Inputs()
    noneInputs.hasThreads = false
    #expect(S.eventKeptThroughRefresh(sent, noneInputs) == nil)
    var outInputs = S.Inputs()
    outInputs.signedIn = false
    #expect(S.eventKeptThroughRefresh(sent, outInputs) == nil, "signed out replaces it")
  }

}
