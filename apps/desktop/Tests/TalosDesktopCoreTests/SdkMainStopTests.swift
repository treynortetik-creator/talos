import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("SDK Main stop")
struct SdkMainStopTests {
  private let base = Date(timeIntervalSince1970: 1_800_000_000)
  private func file(phase: String = "stopped", reason: String? = "start_failed", note: String? = nil, startId: String? = nil, at: Date?) -> Data {
    var o: [String: Any] = ["phase": phase]
    if let reason { o["stopReason"] = reason }
    if let note { o["note"] = note }
    if let startId { o["startId"] = startId }
    if let at { o["supervisor"] = ["pid": 1, "updated": ISO8601DateFormatter().string(from: at)] }
    return (try? JSONSerialization.data(withJSONObject: o)) ?? Data()
  }

  @Test func onlyAStoppedStartFailureAfterNotBeforeCounts() {
    #expect(SdkMainStop.read(file(at: base), notBefore: base.addingTimeInterval(-1))?.reason == "start_failed")
    #expect(SdkMainStop.read(file(at: base), notBefore: base.addingTimeInterval(1)) == nil, "written before this start")
    #expect(SdkMainStop.read(file(at: nil), notBefore: base) == nil, "no readable time cannot be proven to be this start's")
    #expect(SdkMainStop.read(file(phase: "running", reason: nil, at: base), notBefore: base) == nil)
    #expect(SdkMainStop.read(file(reason: "user", at: base), notBefore: base) == nil, "the owner's own stop is not a failure")
    #expect(SdkMainStop.read(Data("{".utf8), notBefore: base) == nil && SdkMainStop.read(nil) == nil)
  }

  @Test func aStopOfTheStartAttemptAlreadyOnFileWhenTheWaitBeganIsOldHoweverFreshItsStamp() {
    #expect(SdkMainStop.read(file(startId: "a", at: base), notBefore: base, ignoringStartId: "a") == nil)
    #expect(SdkMainStop.read(file(startId: "b", at: base), notBefore: base, ignoringStartId: "a")?.startId == "b")
    #expect(SdkMainStop.read(file(at: base), notBefore: base, ignoringStartId: "a")?.reason == "start_failed", "no id on file: the time rule decides")
    #expect(SdkMainStop.startId(of: file(phase: "running", reason: nil, startId: "c", at: base)) == "c" && SdkMainStop.startId(of: nil) == nil)
  }

  @Test func aConnectionNoteIsSaidInTheOwnersWordsAndOtherNotesAsTheyAre() {
    let mcp = SdkMainStop.read(file(note: "MCP error -32000: Connection closed.", at: base))
    #expect(mcp?.sentence == OnboardingCopy.startConnectionStopped)
    #expect(mcp?.note == "MCP error -32000: Connection closed.")
    #expect(SdkMainStop.read(file(note: "Claude isn't signed in.\nmore", at: base))?.sentence == "Claude isn't signed in.")
    #expect(SdkMainStop.read(file(at: base))?.sentence == OnboardingCopy.startDidNotStart)
    #expect(SdkMainStop.read(file(reason: "crash_loop", at: base))?.sentence == OnboardingCopy.startKeptStopping)
  }

  @Test func theLastBridgeErrorIsTheNewestErrorLineAndNothingElse() {
    let log = ["{\"level\":\"error\",\"msg\":\"old\"}", "{\"level\":50,\"msg\":\"newest\"}", "{\"level\":\"info\",\"msg\":\"fine\"}", "torn {"]
    #expect(BridgeLogTail.lastError(Data(log.joined(separator: "\n").utf8)) == "newest")
    #expect(BridgeLogTail.lastError(Data("{\"level\":\"info\",\"msg\":\"x\"}".utf8)) == nil && BridgeLogTail.lastError(nil) == nil)
  }

  @Test func theDetailsBlockAddsTheExtraLinesCleaned() {
    let b = DetailsBlock.block(step: "Starting Talos", reason: "r", version: "1", home: "/home/alex", user: "alex", extra: ["Note: see /home/alex/x"])
    #expect(b == "Talos 1\nStep: Starting Talos\nr\nNote: see ~/x")
  }
}
