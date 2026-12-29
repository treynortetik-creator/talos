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
}
