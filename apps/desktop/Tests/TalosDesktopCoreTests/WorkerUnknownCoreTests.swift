import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@Suite("Option C unknowns, core")
struct WorkerUnknownCoreTests {
  @Test(arguments: [
    "can't find session: t-trip",
    "no server running on /private/tmp/tmux-501/talos-test-1-a",
    "error connecting to /private/tmp/tmux-501/talos-test-1-a (No such file or directory)",
  ])
  func whatTmuxSaysWhenASessionIsGone(_ err: String) {
    #expect(TmuxCommands.saysGone(status: 1, stderr: err + "\n", timedOut: false))
  }

  @Test(arguments: [
    "error connecting to /private/tmp/tmux-501/talos (Resource temporarily unavailable)",
    "error connecting to /private/tmp/tmux-501/talos (Too many open files)",
    "server exited unexpectedly",
    "lost server",
    "",
    "The file \u{201C}tmux\u{201D} doesn\u{2019}t exist. (No such file or directory)",  // Process.run throwing: status 127
    "some wording from a tmux nobody has seen yet",
  ])
  func anyOtherFailureSaysNothing(_ err: String) {
    #expect(!TmuxCommands.saysGone(status: 1, stderr: err, timedOut: false))
    #expect(!TmuxCommands.saysGone(status: 127, stderr: err, timedOut: false))
  }

  @Test func aTimedOutOrSuccessfulNewSessionIsNeverAskedAgain() {
    // The command may have run: asking again could start the agent twice.
    #expect(!TmuxCommands.saysServerWentAway(status: 15, stderr: "server exited unexpectedly", timedOut: true))
    #expect(!TmuxCommands.saysServerWentAway(status: 0, stderr: "server exited unexpectedly", timedOut: false))
  }

  @Test func aDedicatedBlockWeCantReadIsUnreadableNotOff() {
    func read(_ s: String) -> DedicatedSettings? { DedicatedSettings.readable(Data(s.utf8)) }
    #expect(read(#"{"dedicated":"yes"}"#) == nil)
    #expect(read(#"{"dedicated":{"enabled":"yes"}}"#) == nil)
    #expect(read("[]") == nil)
    #expect(read("{ half a file") == nil)
    // an entry that is not a thread is left out and the rest is read (WorkerTwinsCoreTests): the last good list could be the wider one
    #expect(read(#"{"dedicated":{"enabled":true},"threads":[1]}"#)?.droppedEntries == [1])
    #expect(read(#"{"dedicated":{"enabled":true},"threads":{"0":1}}"#) == nil)
    #expect(read(#"{"dedicated":{"enabled":true},"threads":[]}"#)?.threads.isEmpty == true)
    // control: a file that says off, or says nothing, is off
    #expect(read(#"{"dedicated":{"enabled":false}}"#) == .off)
    #expect(read(#"{"dedicated":{}}"#) == .off)
    #expect(read("{}") == .off)
  }

  @Test func theRealResumeErrorsAreMissingSessions() {
    for row in ["No conversation found with session ID: 6f1c2a9e-4b3d", "No session found with ID 6f1c2a9e-4b3d."] {
      #expect(DialogMatcher.resumeMissing(["", row]))
      #expect(DialogMatcher.workerScreen([row]) == .resumeMissing)
      #expect(!DialogMatcher.workerScreen([row]).isDialog)
    }
    #expect(!DialogMatcher.resumeMissing(["  we saw No conversation found with session ID: x in the log"]))
  }
}
