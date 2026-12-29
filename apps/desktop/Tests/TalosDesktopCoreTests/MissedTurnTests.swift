import Foundation
import Testing
@testable import TalosDesktopCore

/// The missed turn ("Dante falls asleep", 2026-11-19): a model response that streamed only an empty thinking block (assistant record, content
/// ["thinking"], stop_reason null), after which Claude Code ended the turn with no error and no Stop record. Main sits idle at its prompt and
/// the owner's message goes unanswered. Records below have the shapes of the real transcript (types, flags and block kinds only; no content).
@Suite struct MissedTurnTests {
  private let told = Date(timeIntervalSince1970: 1_000)
  private let idle = ["❯ hello", "", "⏺ Read(file)", "", String(repeating: "─", count: 80), "❯ ", String(repeating: "─", count: 80), "  ⏵⏵ bypass permissions on"]
  private func status(unseen: Date?, resends: Bool = true, stop: Date? = nil) -> BridgeStatus {
    var s = BridgeStatus(pid: 42, mode: .live, relayConnected: true, lastConnectAt: nil, lastCloseCode: nil, queueDepth: 0, permissionRelay: false, updatedAt: Date())
    s.unseenOldestAt = unseen
    s.mainResend = resends
    s.lastStopAt = stop
    return s
  }
  private let thinkingTail = MainStall.Transcript(size: 100, tail: .thinking(since: Date(timeIntervalSince1970: 1_003)))

  /// One supervisor tick as `watchMain` makes it: the pane's own idle reading is what the watch is told.
  private func tick(_ w: inout MainWatch, at t: Double, unseen: Date? = nil, resends: Bool = true, rows: [String]?, transcript: MainStall.Transcript? = nil, stop: Date? = nil) {
    w.observe(status: status(unseen: unseen ?? told, resends: resends, stop: stop), paneOutputAt: told.addingTimeInterval(1 + t), awakeNow: t)
    w.observeStall(rows: rows, transcript: transcript ?? thinkingTail, awakeNow: t, idle: rows.map { MainStall.idlePrompt(escapedRows: $0) })
  }

  /// The first tick of every case is 0: the thinking record is already the tail, nothing has changed since.
  private func run(_ rows: [String], to end: Int, transcript: MainStall.Transcript? = nil, resends: Bool = true, stop: Date? = nil) -> MainWatch {
    var w = MainWatch()
    for t in 0...end { tick(&w, at: Double(t), resends: resends, rows: rows, transcript: transcript, stop: stop) }
    return w
  }

  private func rec(_ type: String, _ extra: String = "", at: String, blocks: String? = nil, stop: String = "null", sidechain: Bool = false) -> String {
    let msg = blocks.map { #","message":{"role":"assistant","stop_reason":\#(stop),"content":[\#($0)]}"# } ?? ""
    return #"{"type":"\#(type)","isSidechain":\#(sidechain)\#(extra),"timestamp":"\#(at)"\#(msg)}"#
  }
  /// Stall 1 of Dante's transcript: tool_use, its result, an api-request record, then the thinking-only record, then an owner enqueue.
  private var stallOne: [String] {
    [
      rec("assistant", at: "2026-11-19T20:00:50.444Z", blocks: #"{"type":"tool_use"}"#, stop: #""tool_use""#),
      #"{"type":"attachment","timestamp":"2026-11-19T20:00:50.508Z"}"#,
      #"{"type":"user","timestamp":"2026-11-19T20:00:50.616Z","message":{"content":[{"type":"tool_result"}]}}"#,
      #"{"type":"api-request","timestamp":"2026-11-19T20:00:50.643Z"}"#,
      rec("assistant", at: "2026-11-19T20:00:53.129Z", blocks: #"{"type":"thinking","thinking":""}"#),
    ]
  }
  private func tail(_ lines: [String]) -> MainStall.Transcript.Tail { MainStall.tail(of: Data((lines.joined(separator: "\n") + "\n").utf8), startsMidFile: false) }
  private let thinkingAt = Date(timeIntervalSince1970: 1_795_118_453.129)

  @Test func theRealThinkingOnlyRecordIsTheTailThroughTheNoiseThatFollowsIt() {
    #expect(tail(stallOne) == .thinking(since: thinkingAt))
    // stall 2: a system record (subtype away_summary) three minutes later, and queue-operation records, are not a turn
    let away = #"{"type":"system","subtype":"away_summary","isSidechain":false,"timestamp":"2026-11-19T20:07:02.558Z"}"#
    let queue = #"{"type":"queue-operation","operation":"enqueue","timestamp":"2026-11-19T20:11:45.938Z"}"#
    let dequeue = #"{"type":"queue-operation","operation":"dequeue","timestamp":"2026-11-19T20:11:45.953Z"}"#
    #expect(tail(stallOne + [away]) == .thinking(since: thinkingAt))
    #expect(tail(stallOne + [away, queue, dequeue, #"{"type":"last-prompt"}"#, #"{"type":"mode"}"#]) == .thinking(since: thinkingAt))
    // a new owner message after it is a new pending turn
    let user = #"{"type":"user","isSidechain":false,"timestamp":"2026-11-19T20:11:45.985Z","message":{"role":"user","content":"hello"}}"#
    #expect(tail(stallOne + [away, queue, dequeue, user]) == .awaitingModel(since: Date(timeIntervalSince1970: 1_795_119_105.985)))
  }

  @Test func whenMainRepliedThereIsNothingToResend() {
    var w = run(idle, to: 100)
    #expect(w.takeMissed(awakeNow: 100) == told)
    // the model's record appears
    tick(&w, at: 101, rows: idle, transcript: .init(size: 300, tail: .answered))
    #expect(w.takeMissed(awakeNow: 101) == nil)
    // and the reply (a bridge tool call) clears the bridge's unseen time: nothing is waiting
    var replied = run(idle, to: 100)
    replied.observe(status: status(unseen: nil), paneOutputAt: told.addingTimeInterval(120), awakeNow: 101)
    #expect(replied.takeMissed(awakeNow: 101) == nil)
  }

  /// The real shape of a stopped-mid-stream turn: delivery, a thinking-only record, no Stop record, nothing after.
  private var stoppedMidStream: MainStall.Transcript { .init(size: 100, tail: tail(stallOne)) }

  @Test func aStopTheBridgeRecordedAfterTheDeliveryMeansNoResendAndNoLine() {
    let stopAfter = told.addingTimeInterval(5)
    let w = run(idle, to: 300, transcript: stoppedMidStream, stop: stopAfter)
    #expect(w.takeMissed(awakeNow: 300) == nil, "idle, thinking-only, 90 s and then some, but the owner stopped it")
    #expect(w.stalled() == nil)
    // the same shapes with no stop record are the genuine miss
    let genuine = run(idle, to: 90, transcript: stoppedMidStream)
    #expect(genuine.takeMissed(awakeNow: 90) == told)
    // a stop at the very moment of delivery counts (not strictly later)
    #expect(run(idle, to: 300, transcript: stoppedMidStream, stop: told).takeMissed(awakeNow: 300) == nil)
  }

  @Test func anEscTypedInThePaneAfterTheMessageIsAlsoNotAMiss() {
    var w = MainWatch()
    for t in 0...200 {
      tick(&w, at: Double(t), rows: idle, transcript: stoppedMidStream)
      if t == 40 { w.notePaneKeys(told.addingTimeInterval(40)) }
    }
    #expect(w.takeMissed(awakeNow: 200) == nil)
    var early = MainWatch()
    early.notePaneKeys(told.addingTimeInterval(-50))  // typed before the message arrived
    for t in 0...90 { tick(&early, at: Double(t), rows: idle, transcript: stoppedMidStream) }
    #expect(early.takeMissed(awakeNow: 90) == told)
  }

  /// The thinking-only tail of the real shapes, after the bridge said the message was sent again.
  private func resentWatch() -> MainWatch {
    var w = run(idle, to: 90)
    w.askedMissed(unseenAt: told, min: 2, awakeNow: 90)
    _ = w.settleAwaiting(answer: .init(unseenAt: told, sent: true), awakeNow: 92)
    return w
  }

  @Test func aSecondMissIsToldOnceAtNinetySecondsFromTheResendAndAsksForNoSecondResend() {
    var w = resentWatch()
    #expect(w.takeMissedAgain(awakeNow: 92) == nil, "not at once: the resend itself is not a miss")
    for t in 93...181 { tick(&w, at: Double(t), rows: idle) }
    #expect(w.takeMissedAgain(awakeNow: 181) == nil, "89 s after the resend")
    tick(&w, at: 182, rows: idle)
    #expect(w.takeMissedAgain(awakeNow: 182) == told, "90 s after the resend")
    #expect(w.takeMissed(awakeNow: 182) == nil, "never a second request")
    w.missedAgainNoted()
    for t in 183...2000 { tick(&w, at: Double(t), rows: idle) }
    #expect(w.takeMissedAgain(awakeNow: 2000) == nil && w.takeMissed(awakeNow: 2000) == nil, "once per message")
    // the next message starts over
    let next = Date(timeIntervalSince1970: 9_000)
    for t in 3000...3100 { tick(&w, at: Double(t), unseen: next, rows: idle) }
    #expect(w.takeMissedAgain(awakeNow: 3100) == nil && w.takeMissed(awakeNow: 3100) == next)
  }
}
