import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The pointer and copy mode. A pane the owner scrolled back is in tmux's copy mode, and every key sent to it then goes to the mode,
/// not to Claude: letters are mode commands, Enter leaves the mode (and was counted as the line delivered), Backspace moves the mode's
/// cursor (and was counted as a round of clearing). So while `#{pane_in_mode}` is 1 the pointer typer sends nothing at all, and the
/// same when that value cannot be read: a mode nobody could read is not "no mode". What is owed stays owed, and goes in once the
/// owner has left the mode. The bridge's port says the same (apps/bridge/src/worker-lifecycle/owed-pointer.ts).
///
/// Real private tmux; never `-L talos`. The manager's tmux is a wrapper that writes down every `send-keys` it is asked for, so
/// "nothing was sent" is read off what the manager really ran, not off what the fake happened to show. It writes down every read
/// of the mode too, so "nothing was sent while held" waits for ticks that looked at the mode and held (`heldReads`), not for a
/// length of time: a slow machine makes the wait longer, never the answer different. (The two "not typed a second time" checks
/// after a delivery wait for whole ticks of the manager instead (`ticksPass`): nothing is owed then, so nothing is read.)
///
/// The pointer's sends are `if-shell` invocations that send only when the pane is in no mode (`TmuxCommands.unlessInMode`). The
/// wrapper writes one of those down only when it sent something (it did not print the in-mode marker), so `sent` is still "what
/// reached the pane", and it can put the pane in copy mode right before such an invocation runs (`scroll-before-send`): the gap
/// between a separate check and a separate send, played with no timing.
private let scenario = "review-worker.sh"

/// The manager's wall clock, which a test can set ahead to play "the claim deadline has passed" on a copy of the app that never went away.
private final class WallClock: @unchecked Sendable {
  private let l = NSLock()
  private var offset: Double = 0
  var now: Double { l.withLock { Date().timeIntervalSince1970 + offset } }
  func jump(_ s: Double) { l.withLock { offset += s } }
}

extension WorkerRig {
  fileprivate var sentLog: String { root + "/sent.log" }
  fileprivate var enterFault: String { root + "/enter-fault" }
  fileprivate var readLog: String { root + "/mode-reads.log" }
  /// With this file there, the wrapper puts the pane in copy mode right before the next send of keys runs (once): after every check
  /// the manager made on its own, and before the keys.
  fileprivate var scrollBeforeSend: String { root + "/scroll-before-send" }
  /// The real tmux, except: every `send-keys` invocation is logged (one line each, before it runs; one inside an `if-shell` after
  /// it ran, and only if it sent), and so is every read of `#{pane_in_mode}`; with `enter-fault` there, an Enter fails.
  fileprivate func copyModeShim() throws -> String {
    let p = root + "/tmux-copymode"
    try """
    #!/bin/bash
    keys= read= enter= guarded=
    for a in "$@"; do
      case "$a" in
        send-keys) keys=1 ;;
        send-keys\\ *) keys=1; guarded=1; case "$a" in *" Enter" | *" Enter "*) enter=1 ;; esac ;;  # the send of an if-shell: one string
        '#{pane_in_mode}') read=1 ;;
        Enter) enter=1 ;;
      esac
    done
    if [ -n "$keys" ]; then
      if [ -n "$enter" ] && [ -f '\(enterFault)' ]; then echo "$*" >> '\(sentLog)'; echo "server busy" >&2; exit 1; fi
      if rm '\(scrollBeforeSend)' 2>/dev/null; then  # once
        '\(Rig.tmuxPath!)' -L '\(socket)' -f '\(Rig.tmuxConf)' copy-mode -t '=t-trip:' 2>/dev/null
      fi
      if [ -n "$guarded" ]; then
        out="$('\(Rig.tmuxPath!)' "$@")"; rc=$?
        [ "$out" = '\(TmuxCommands.inModeMarker)' ] || echo "$*" >> '\(sentLog)'  # held by the mode: nothing reached the pane
        [ -z "$out" ] || printf '%s\\n' "$out"
        exit $rc
      fi
      echo "$*" >> '\(sentLog)'
      exec '\(Rig.tmuxPath!)' "$@"
    fi
    if [ -n "$read" ]; then
      echo read >> '\(readLog)'
    fi
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: p, atomically: true, encoding: .utf8)
    chmod(p, 0o755)
    return p
  }

  fileprivate var sent: [String] { completeLines(sentLog) }
  fileprivate var reads: Int { completeLines(readLog).count }
  /// Waits for `n` more reads of the mode by the manager: with a pointer owed, each is a tick (or a send) that looked and held.
  fileprivate func heldReads(_ n: Int = 4, sourceLocation: SourceLocation = #_sourceLocation) {
    let from = reads
    #expect(wait(15) { reads >= from + n }, "the manager never read the pane's mode (\(reads - from) of \(n) reads)", sourceLocation: sourceLocation)
  }
  fileprivate var inMode: Bool { tmuxCmd(["display-message", "-p", "-t", "=t-trip:", "#{pane_in_mode}"]).out.hasPrefix("1") }
  fileprivate func scrollBack() {
    #expect(tmuxCmd(["copy-mode", "-t", "=t-trip:"]).ok)
    #expect(wait(5) { inMode }, "control: the pane never entered copy mode")
  }
  fileprivate func leaveMode() {
    #expect(tmuxCmd(["send-keys", "-t", "=t-trip:", "-X", "cancel"]).ok)
    #expect(wait(5) { !inMode }, "control: the pane never left copy mode")
  }
}

@Suite("The pointer and copy mode", .serialized, .enabled(if: Rig.hasTmux))
struct PointerCopyModeTests {
  private let line = "trip \(PointerTyper.text)"
  private let second = ["m_01JBF3V7Q8K2M4N6P8R0S2T402"]

  /// A warm worker whose first pointer went in the ordinary way (the control: this rig types, and the wrapper sees it).
  private func warm(clock: WallClock? = nil) throws -> WorkerRig {
    let r = try WorkerRig(scenario: scenario)
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    let shim = try r.copyModeShim()
    if let clock {
      r.manager(tmux: shim, now: { clock.now }).startTicking()
    } else {
      r.manager(tmux: shim).startTicking()
    }
    try r.wake("trip")
    #expect(r.wait(10) { r.typedLines.count == 1 }, "control: the first pointer is typed: \(r.why("trip"))")
    // The wrapper writes a guarded send down after tmux has run it, so the fake can log the typed line before the wrapper logs the
    // Enter that typed it. Wait for both: a `before` taken without the Enter would count that Enter as a later send.
    let w = waitUntil(timeout: 15, observe: { r.sent }) { $0.count >= 2 }
    #expect(w.ok, "control: the wrapper logs what the manager sends: \(w)")
    return r
  }

  /// Our line in the box with its Enter owed (the Enter failed), on the same wrapper.
  private func enterOwed(_ how: String = "crash", clock: WallClock? = nil) throws -> WorkerRig {
    let r = try WorkerRig(scenario: scenario)
    r.env["FAKE_RV_ECHO_BOX"] = "1"
    FileManager.default.createFile(atPath: r.enterFault, contents: nil)
    if let clock {
      r.manager(tmux: try r.copyModeShim(), now: { clock.now }).startTicking()
    } else {
      r.firstCopy(how, tmux: try r.copyModeShim()).startTicking()
    }
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") && r.screen().contains(PointerTyper.text) }, "the text was never typed: \(r.why("trip"))")
    #expect(r.wait(5) { r.owed().enter == true && r.owed().until != nil }, "the owed Enter is not on disk: \(r.owed())")
    // the same order as in `warm`: the text is on the screen before the wrapper has written its send down
    let w = waitUntil(timeout: 15, observe: { r.sent }) { s in s.contains { $0.contains(PointerTyper.text) } && s.contains { $0.contains("Enter") } }
    #expect(w.ok, "control: the wrapper logs the text and the failed Enter: \(w)")
    return r
  }

  // MARK: the check and the send are one tmux invocation

  /// The owner scrolls back after every check the manager can make on its own and right before the keys go (the wrapper does it as the
  /// send is about to run). As two invocations, a read of the mode and then a `send-keys`, that scroll landed between them and the
  /// line was typed into copy mode as its commands. The send now carries its own check, inside tmux, so nothing is sent.
  @Test func aModeEnteredRightBeforeTheSendNeverGetsTheLine() throws {
    let r = try warm()
    defer { r.teardown() }
    FileManager.default.createFile(atPath: r.scrollBeforeSend, contents: nil)
    let before = r.sent
    try r.wake("trip", ids: second)
    #expect(r.wait(10) { r.inMode }, "control: the wrapper never put the pane in copy mode")
    r.heldReads()
    #expect(r.sent == before, "the line was typed into copy mode: \(r.sent.dropFirst(before.count))")
    #expect(r.inMode, "the owner was thrown out of copy mode")
    #expect(r.typedLines.count == 1 && r.owed().until != nil && r.owed().enter == nil, "\(r.typedLines) \(r.owed())")
    r.leaveMode()
    #expect(r.wait(10) { r.typedLines.count == 2 }, "\(r.typedLines)")
    #expect(r.typedLines.last == line, "something else went in with the line: \(r.typedLines)")
  }

  /// The same for the Enter of a line already in the box: it would only have left the mode, and the line was counted as delivered.
  @Test func aModeEnteredRightBeforeTheSendNeverGetsTheEnter() throws {
    let r = try enterOwed()
    defer { r.teardown() }
    FileManager.default.createFile(atPath: r.scrollBeforeSend, contents: nil)  // armed first: the failing Enter does not take it
    r.heldReads(2)
    unlink(r.enterFault)  // the next Enter would go through
    #expect(r.wait(10) { r.inMode }, "control: the wrapper never put the pane in copy mode")
    let before = r.sent
    r.heldReads()
    #expect(r.sent == before, "an Enter was sent into copy mode: \(r.sent.dropFirst(before.count))")
    #expect(r.inMode, "the Enter left copy mode for the owner")
    #expect(r.typedLines.isEmpty && r.owed().until != nil && r.owed().enter == true, "counted as delivered: \(r.typedLines) \(r.owed())")
    r.leaveMode()
    #expect(r.wait(10) { r.typedLines.count == 1 }, "\(r.typedLines)")
    #expect(r.typedLines.first == line, "\(r.typedLines)")
  }

  // MARK: a hold by copy mode shows as Needs you, says nothing in the thread, and the pointer keeps its deadline

  /// A pointer held back by copy mode shows as Needs you until the mode is left, and posts no line in the thread (the hub waits 10
  /// minutes for the session before Main takes the message, and says so itself); a later hold is a new one, flagged again.
  @Test func aHoldByCopyModeShowsNeedsYouOncePerHoldAndSaysNothing() throws {
    let r = try warm()
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)
    r.mgr.tune { $0.draftNoticeAfter = 1 }
    r.scrollBack()
    try r.wake("trip", ids: second)
    #expect(r.wait(15) { r.mgr.needsYou()["trip"] == "scrolled back" }, "the hold was not flagged: \(r.mgr.needsYou()) \(r.owed())")
    r.heldReads(6)
    #expect(log.all.isEmpty, "a line was posted for the hold: \(log.all)")
    #expect(r.typedLines.count == 1 && r.owed().until != nil, "\(r.typedLines) \(r.owed())")
    // out of the mode inside the deadline: the line goes in, and the thread no longer waits on the owner
    r.leaveMode()
    #expect(r.wait(10) { r.typedLines.count == 2 }, "\(r.typedLines)")
    #expect(r.wait(5) { r.mgr.needsYou()["trip"] == nil }, "\(r.mgr.needsYou())")
    // a second hold is its own
    r.scrollBack()
    try r.wake("trip", ids: ["m_01JBF3V7Q8K2M4N6P8R0S2T403"])
    #expect(r.wait(15) { r.mgr.needsYou()["trip"] == "scrolled back" }, "the second hold was not flagged: \(r.mgr.needsYou())")
    #expect(log.all.isEmpty, "a line was posted for the second hold: \(log.all)")
  }

  /// A pointer of this copy of the app had no deadline: held back by copy mode for an hour, it was typed when the mode was left, for
  /// a message the hub had given to main long before. It keeps its deadline now. Past it, the thread shows as Needs you at once (and no
  /// line is posted: Main's own line says it took the message), nothing is settled while the mode lasts, and out of the mode the
  /// pointer is dropped, never typed.
  @Test func aPointerHeldByCopyModePastItsDeadlineIsDroppedNotTypedLate() throws {
    let clock = WallClock()
    let r = try warm(clock: clock)
    defer { r.teardown() }
    let log = NoticeLog()
    r.trackNotices(log)  // draftNoticeAfter stays at 120 s: only the deadline can make the flag due
    r.scrollBack()
    let before = r.sent
    try r.wake("trip", ids: second)
    #expect(r.wait(5) { r.owed().until != nil }, "the pointer is not owed: \(r.owed())")
    r.heldReads()
    #expect(r.mgr.needsYou()["trip"] == nil, "flagged before the deadline or the wait: \(r.mgr.needsYou())")
    clock.jump(700)  // past the claim deadline: the hub has given the message to main
    #expect(r.wait(15) { r.mgr.needsYou()["trip"] == "scrolled back" }, "not flagged at the deadline: \(r.mgr.needsYou())")
    r.heldReads()
    #expect(r.owed().until != nil, "settled with the pane in copy mode: \(r.owed())")
    r.leaveMode()
    #expect(r.wait(10) { r.owed().until == nil }, "never dropped: \(r.owed())")
    r.ticksPass()
    #expect(r.typedLines.count == 1, "typed for a message main has: \(r.typedLines)")
    #expect(r.sent == before, "\(r.sent.dropFirst(before.count))")
    #expect(r.wait(5) { r.mgr.needsYou()["trip"] == nil }, "\(r.mgr.needsYou())")
    #expect(log.all.isEmpty, "a line was posted by the Mac: \(log.all)")
  }

  /// The same with our line already in the box and only its Enter owed: past the deadline the Enter is never pressed. Out of the mode
  /// the line is taken out of the box (no client is attached, so the Backspaces can only delete our own characters).
  @Test func anEnterHeldByCopyModePastItsDeadlineIsNotPressedLate() throws {
    let clock = WallClock()
    let r = try enterOwed(clock: clock)
    defer { r.teardown() }
    r.scrollBack()
    r.heldReads(2)
    unlink(r.enterFault)  // an Enter would go through now
    clock.jump(700)
    r.heldReads()
    #expect(r.typedLines.isEmpty && r.owed().enter == true, "\(r.typedLines) \(r.owed())")
    r.leaveMode()
    #expect(r.wait(10) { !r.screen().contains(PointerTyper.text) }, "our line was left in the box:\n\(r.screen())")
    #expect(r.wait(5) { r.owed().until == nil && r.owed().enter == nil }, "\(r.owed())")
    r.ticksPass()
    #expect(r.typedLines.isEmpty, "the Enter went in after the deadline: \(r.typedLines)")
  }

}
