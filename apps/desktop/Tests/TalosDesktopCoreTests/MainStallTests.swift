import Foundation
import Testing
@testable import TalosDesktopCore

/// A Main whose model request hangs: the message was told to it, no bridge tool call followed, and its screen only redraws the
/// working line's elapsed counter (2026-11-19, a 10.5 minute stall nobody was told about).
@Suite struct MainStallTests {
  private let told = Date(timeIntervalSince1970: 1_000)
  /// `resends`: whether the status says the bridge answers resend requests (an older bridge's does not).
  private func status(unseen: Date?, resends: Bool = true) -> BridgeStatus {
    var s = BridgeStatus(
      pid: 42, mode: .live, relayConnected: true, lastConnectAt: nil, lastCloseCode: nil, queueDepth: 0, permissionRelay: false,
      updatedAt: Date())
    s.unseenOldestAt = unseen
    s.mainResend = resends
    return s
  }
  /// The pane as Claude Code draws a request in flight: the working line, then the input box.
  private func rows(_ working: String = "✻ Pondering… (19s · still thinking)", above: String = "❯ hello") -> [String] {
    [above, "", working, "", String(repeating: "─", count: 80), "❯ ", String(repeating: "─", count: 80), "  ⏵⏵ bypass permissions on · esc to interrupt"]
  }
  /// The transcript as Claude Code has it when the delivered message is the newest turn: a user record, nothing from the model after.
  private func waiting(_ size: Int64 = 100, since: Date? = nil) -> MainStall.Transcript {
    .init(size: size, tail: .awaitingModel(since: since ?? told))
  }
  private func tick(_ w: inout MainWatch, at t: Double, unseen: Date? = nil, resends: Bool = true, rows r: [String]?, transcript: MainStall.Transcript?? = nil) {
    w.observe(status: status(unseen: unseen ?? told, resends: resends), paneOutputAt: told.addingTimeInterval(1 + t), awakeNow: t)
    w.observeStall(rows: r, transcript: transcript ?? waiting(), awakeNow: t)
  }
  /// The same request a second later: only the elapsed counter moved. (A label that is not "thinking": the short limit applies.)
  private func counter(_ s: Int) -> [String] { rows("✻ Working… (\(s)s · ↓ 77 tokens)") }
  private func thinking(_ s: Int) -> [String] { rows("✻ Pondering… (\(s)s · still thinking)") }

  @Test func itFiresAtTheContractsTimeAndOnlyOnce() {
    var w = MainWatch()
    for t in stride(from: 0.0, to: MainRestartContract.stallS, by: 1) { tick(&w, at: t, rows: counter(Int(t) + 19)) }
    #expect(w.stalled() == nil)
    tick(&w, at: MainRestartContract.stallS, rows: counter(300))
    #expect(w.stalled() == told)
    #expect(w.wantsStallReads, "it keeps reading while the line is up, to clear it")
    for t in stride(from: MainRestartContract.stallS + 1, to: 600, by: 1) { tick(&w, at: t, rows: counter(Int(t) + 19)) }
    #expect(w.stalled() == told)
  }

  @Test func aRedrawOfTheElapsedCounterAloneIsNotProgress() {
    var w = MainWatch()
    // the pane's own output time moves every second (tick() feeds it), the body does not
    for t in 0...Int(MainRestartContract.stallS) { tick(&w, at: Double(t), rows: counter(t)) }
    #expect(w.stalled() == told)
  }

  /// The model answered (an assistant record after the stall point): the line comes down, and is not told again for this message.
  @Test func anAssistantRecordAfterTheStallPointClearsItForGood() {
    var w = MainWatch()
    for t in 0...180 { tick(&w, at: Double(t), rows: counter(t)) }
    #expect(w.stalled() == told)
    tick(&w, at: 181, rows: counter(181), transcript: .init(size: 300, tail: .answered))
    #expect(w.stalled() == nil)
    #expect(!w.wantsStallReads)
    for t in 182...900 { tick(&w, at: Double(t), rows: counter(t), transcript: waiting(300)) }
    #expect(w.stalled() == nil, "told once for this message")
  }

  /// A Main running a tool or a sub-agent: the newest turn is the model's own tool_use, no result back. Not a stalled request.
  @Test func aMainRunningAToolOrSubAgentIsNeverStalled() {
    var w = MainWatch()
    for t in 0...900 { tick(&w, at: Double(t), rows: counter(t), transcript: .init(size: 500, tail: .answered)) }
    #expect(w.stalled() == nil)
  }

  /// A real, long think: the label says thinking and the token count is frozen. It gets the longer limit.
  @Test func aLongThinkStaysQuietAtTheShortLimitAndFiresAtTheLongOne() {
    var w = MainWatch()
    for t in 0..<Int(MainRestartContract.stallThinkingS) { tick(&w, at: Double(t), rows: thinking(t)) }
    #expect(w.stalled() == nil, "quiet at 180 s and well past it, until 300 s")
    tick(&w, at: MainRestartContract.stallThinkingS, rows: thinking(300))
    #expect(w.stalled() == told)
  }

  // MARK: reading the transcript's tail

  private let incident = [
    #"{"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-19T02:37:46.100Z"}"#,
    #"{"type":"user","timestamp":"2026-11-19T02:37:47.000Z","origin":{"kind":"channel"},"message":{"role":"user","content":"hi"}}"#,
    #"{"type":"attachment","timestamp":"2026-11-19T02:37:47.200Z"}"#,
    #"{"type":"system","subtype":"api_request","timestamp":"2026-11-19T02:37:47.900Z"}"#,
  ]
  private func tail(_ lines: [String]) -> MainStall.Transcript.Tail { MainStall.tail(of: Data((lines.joined(separator: "\n") + "\n").utf8), startsMidFile: false) }

  /// Both stalls of 2026-11-19, record for record (times as in the real transcript), each with the non-message records Claude Code
  /// writes between them (queue-operation, attachment, api-request, system, frame-link), which are never a turn.
  private let noise = [
    #"{"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-19T02:48:27.100Z"}"#,
    #"{"type":"attachment","timestamp":"2026-11-19T02:48:27.700Z"}"#,
    #"{"type":"system","subtype":"api_request","timestamp":"2026-11-19T02:48:27.808Z"}"#,
    #"{"type":"frame-link","timestamp":"2026-11-19T02:48:28.000Z"}"#,
  ]
  private let secondUser = #"{"type":"user","timestamp":"2026-11-19T02:48:27.675Z","origin":{"kind":"channel"},"message":{"role":"user","content":"are you there"}}"#
  private let thinkingOnly = #"{"type":"assistant","timestamp":"2026-11-19T02:48:33.535Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":""}]}}"#

  /// Claude Code gives up on a hung request with a synthetic assistant record ("API Error: Request timed out"). That is a failed turn,
  /// not an answer: the record is skipped, so the turn before it still reads as unanswered.
  @Test func aSyntheticApiErrorRecordIsNotAnAnswer() {
    let flagged = #"{"type":"assistant","isApiErrorMessage":true,"timestamp":"2026-11-19T02:58:00.000Z","message":{"content":[{"type":"text","text":"API Error: Request timed out"}]}}"#
    let synthetic = #"{"type":"assistant","timestamp":"2026-11-19T02:58:00.000Z","message":{"model":"<synthetic>","content":[{"type":"text","text":"API Error: Request timed out"}]}}"#
    let since = Date(timeIntervalSince1970: 1_795_056_507.675)
    for rec in [flagged, synthetic] {
      #expect(tail([noise[0], secondUser, noise[2], rec]) == .awaitingModel(since: since))
      #expect(tail([secondUser, thinkingOnly, rec]) == .thinking(since: Date(timeIntervalSince1970: 1_795_056_513.535)))
    }
    #expect(tail([secondUser, #"{"type":"assistant","message":{"model":"claude-x","content":[{"type":"text","text":"hi"}]}}"#]) == .answered)
  }

  /// First stall: nothing from the model after the message. Second: only a thinking record. Both fire, the second on the thinking limit
  /// counted from the thinking record, whatever the label says.
  @Test func bothStallsFireOnTheirOwnClocks() {
    let user = Date(timeIntervalSince1970: 1_795_056_507.675)
    let thought = Date(timeIntervalSince1970: 1_795_056_513.535)
    var first = MainWatch()
    for t in 0...180 { tick(&first, at: Double(t), rows: counter(t), transcript: .init(size: 100, tail: .awaitingModel(since: user))) }
    #expect(first.stalled() == told)
    var second = MainWatch()
    for t in 0..<6 { tick(&second, at: Double(t), rows: counter(t), transcript: .init(size: 100, tail: .awaitingModel(since: user))) }
    let think = MainStall.Transcript(size: 160, tail: .thinking(since: thought))
    for t in 6..<Int(6 + MainRestartContract.stallThinkingS) { tick(&second, at: Double(t), rows: counter(t), transcript: think) }
    #expect(second.stalled() == nil, "the thinking limit runs from the thinking record: quiet at 180 s")
    tick(&second, at: 6 + MainRestartContract.stallThinkingS, rows: counter(400), transcript: think)
    #expect(second.stalled() == told)
  }

  // MARK: a frozen request with no working line on the pane (the owner's Mac, 2026-11-19: 186 s of nothing after a tool result)

  /// The pane with the box and no working line: Claude Code drew no spinner.
  private var blank: [String] { ["❯ hello", "", "⏺ Read(file)", "", String(repeating: "─", count: 80), "❯ ", String(repeating: "─", count: 80), "  ⏵⏵ bypass permissions on"] }

  @Test func aBlankPaneUnderAPendingTurnIsToldAtNinetySecondsNotBefore() {
    #expect(MainRestartContract.stallBlankS == 90)
    var w = MainWatch()
    for t in 0...89 { tick(&w, at: Double(t), rows: blank) }
    #expect(w.stalled() == nil, "89 s: not yet")
    tick(&w, at: 90, rows: blank)
    #expect(w.stalled() == told, "90 s")
  }

  // MARK: records Claude Code writes that are not a pending turn (read from real transcripts)

  private let interrupt = #"{"type":"user","timestamp":"2026-11-19T02:50:00.000Z","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#
  private let interruptForTool = #"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#
  private let interruptResult = #"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"[Request interrupted by user for tool use]"}]}}"#
  private let slashCommand = #"{"type":"user","message":{"role":"user","content":"<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>"}}"#
  private let slashOutput = #"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to Opus</local-command-stdout>"}}"#
  private let caveat = #"{"type":"user","isMeta":true,"message":{"role":"user","content":"<local-command-caveat>Caveat: the messages below were generated by the user while running local commands.</local-command-caveat>"}}"#
  private let reply = #"{"type":"assistant","message":{"model":"claude-x","content":[{"type":"text","text":"done"}]}}"#

  @Test func theOwnersInterruptEndsTheTurnItIsNotAPendingMessage() {
    for rec in [interrupt, interruptForTool, interruptResult] {
      #expect(tail([secondUser, rec]) == .answered, "\(rec)")
      #expect(tail([secondUser, thinkingOnly, rec]) == .answered)
    }
    // a message sent after the interrupt is a new pending turn
    #expect(tail([secondUser, interrupt, secondUser]) == .awaitingModel(since: Date(timeIntervalSince1970: 1_795_056_507.675)))
  }

  @Test func aLocalSlashCommandIsNotAPendingMessage() {
    // after an idle turn: still answered, whatever the command wrote
    #expect(tail([secondUser, reply, caveat, slashCommand, slashOutput]) == .answered)
    #expect(tail([secondUser, reply, slashCommand]) == .answered)
    // and it does not hide a message that really is pending
    #expect(tail([secondUser, slashCommand, slashOutput]) == .awaitingModel(since: Date(timeIntervalSince1970: 1_795_056_507.675)))
    var w = MainWatch()
    let idle = MainStall.Transcript(size: 100, tail: tail([secondUser, reply, caveat, slashCommand, slashOutput]))
    for t in 0...600 { tick(&w, at: Double(t), rows: blank, transcript: idle) }
    #expect(w.stalled() == nil)
  }

  // MARK: the auto-unstick's latch, the bridge's answer and the line

  private func stalledWatch(unseen: Date? = nil) -> MainWatch {
    var w = MainWatch()
    for t in 0...180 { tick(&w, at: Double(t), unseen: unseen, rows: counter(t)) }
    return w
  }

  @Test func theUnstickMayTryOnlyWhileStalledAndOnlyAgainstABridgeThatAnswers() {
    var w = MainWatch()
    for t in 0..<60 { tick(&w, at: Double(t), rows: counter(t)) }
    #expect(w.takeUnstick(awakeNow: 60) == nil, "not stalled yet")
    for t in 60...200 { tick(&w, at: Double(t), rows: counter(t)) }
    #expect(w.takeUnstick(awakeNow: 200) == told)
    var old = MainWatch()
    for t in 0...200 { tick(&old, at: Double(t), resends: false, rows: counter(t)) }
    #expect(old.stalled() == told && old.takeUnstick(awakeNow: 200) == nil, "an older bridge: nothing is pressed, the alarm line stands")
    tick(&w, at: 201, rows: counter(201), transcript: .init(size: 300, tail: .answered))
    #expect(w.stalled() == nil && w.takeUnstick(awakeNow: 201) == nil, "the model answered: nothing to unstick")
  }

  @Test func aNewMessageGetsItsOwnOneTry() {
    var w = stalledWatch()
    w.pressed(unseenAt: told, min: 3, awakeNow: 181)
    let next = Date(timeIntervalSince1970: 5_000)
    for t in 1000...1200 { tick(&w, at: Double(t), unseen: next, rows: counter(t), transcript: waiting(since: next)) }
    #expect(w.unstick == .none, "what was done for the old message is not said of the new one")
    #expect(w.takeUnstick(awakeNow: 1200) == next)
  }

  @Test func theLineWaitsForTheBridgesAnswer() {
    var w = stalledWatch()
    w.pressed(unseenAt: told, min: 3, awakeNow: 181)
    #expect(w.unstick == .awaiting(min: 3))
    #expect(w.settleAwaiting(answer: nil, awakeNow: 190) == nil, "no answer, inside the wait")
    #expect(w.settleAwaiting(answer: .init(unseenAt: told.addingTimeInterval(-9), sent: true), awakeNow: 190) == nil, "another message's answer")
    let done = w.settleAwaiting(answer: .init(unseenAt: told, sent: true), awakeNow: 190)
    #expect(done?.1 == true && done?.0.min == 3)
    #expect(w.unstick == .resent(min: 3) && w.awaiting == nil)
    #expect(w.settleAwaiting(answer: .init(unseenAt: told, sent: true), awakeNow: 191) == nil, "told once")
  }

  @Test func aFailedAnswerOrNoAnswerIsNotSent() {
    var a = stalledWatch()
    a.pressed(unseenAt: told, min: 3, awakeNow: 181)
    #expect(a.settleAwaiting(answer: .init(unseenAt: told, sent: false), awakeNow: 185)?.sent == false)
    #expect(a.unstick == .failed(min: 3))
    var b = stalledWatch()
    b.pressed(unseenAt: told, min: 3, awakeNow: 181)
    #expect(b.settleAwaiting(answer: nil, awakeNow: 181 + MainWatch.answerWithin - 1) == nil)
    #expect(b.settleAwaiting(answer: nil, awakeNow: 181 + MainWatch.answerWithin)?.sent == false)
    #expect(b.unstick == .failed(min: 3))
  }

  @Test func theBridgesAnswerFileIsReadAsItIsWritten() throws {
    let sent = MainResendAnswer.decode(Data(#"{"v":1,"unseen_at":"2026-11-19T02:48:27.675Z","outcome":"sent","delivered":1}"#.utf8))
    #expect(sent == .init(unseenAt: Date(timeIntervalSince1970: 1_795_056_507.675), sent: true))
    let failed = MainResendAnswer.decode(Data(#"{"v":1,"unseen_at":"2026-11-19T02:48:27.675Z","outcome":"failed","delivered":0,"why":"not_held"}"#.utf8))
    #expect(failed?.sent == false)
    let unknown = MainResendAnswer.decode(Data(#"{"v":1,"unseen_at":"2026-11-19T02:48:27.675Z","outcome":"maybe","extra":[1]}"#.utf8))
    #expect(unknown?.sent == false, "an outcome this build does not know is not a send")
    for bad in ["", "[]", #"{"v":2,"unseen_at":"2026-11-19T02:48:27.675Z","outcome":"sent"}"#, #"{"v":1,"outcome":"sent"}"#, #"{"v":1,"unseen_at":"x","outcome":"sent"}"#] {
      #expect(MainResendAnswer.decode(Data(bad.utf8)) == nil, "\(bad)")
    }
  }

}
