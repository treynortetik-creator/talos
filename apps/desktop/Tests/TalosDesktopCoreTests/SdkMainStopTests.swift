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
    #expect(SdkMainStop.startId(of: file(startId: "c", at: base)) == "c" && SdkMainStop.startId(of: nil) == nil)
  }

  /// R2-1 (#1216): only a stop names an old attempt to ignore. A start still running is the one a wait follows, so its id must not be skipped.
  @Test func theStartIdToIgnoreIsTakenOnlyFromAFailureStopOnFile() {
    #expect(SdkMainStop.startId(of: file(phase: "starting", reason: nil, startId: "x", at: base)) == nil)
    #expect(SdkMainStop.startId(of: file(phase: "running", reason: nil, startId: "x", at: base)) == nil)
    #expect(SdkMainStop.startId(of: file(reason: "user", startId: "x", at: base)) == nil, "the owner's stop is not a failure to report")
    #expect(SdkMainStop.startId(of: file(reason: "crash_loop", startId: "x", at: base)) == "x")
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

  private let sealNote = "the host seal is not intact (the app says: the Talos app's code signature does not check out (a sealed resource is missing or invalid, -67054), so its permission hook can't be trusted)"
  private func bad(_ why: String) -> SdkMainHold.SealFacts { .init(seal: nil, why: why) }
  private func good(at: Date) -> SdkMainHold.SealFacts { .init(seal: Data("ok \(Int(at.timeIntervalSince1970))\n".utf8), why: nil) }
  private let signatureWhy = "the Talos app's code signature does not check out (a sealed resource is missing or invalid, -67054), so its permission hook can't be trusted"

  @Test func aSealHoldNeedsTheStartingPhaseTheSealNoteAndABadSealNow() {
    let held = SdkMainHold.read(file(phase: "starting", reason: nil, note: sealNote, startId: "b", at: base), facts: bad(signatureWhy), now: base)
    #expect(held?.sentence == OnboardingCopy.startHeldSeal)
    #expect(held?.sentence.contains("67054") == false, "plain words, no code")
    let other = file(phase: "starting", reason: nil, note: "Main is waiting for its previous process group to stop.", at: base)
    #expect(SdkMainHold.read(other, facts: bad(signatureWhy), now: base) == nil, "a passing wait stays a wait")
    #expect(SdkMainHold.read(file(phase: "running", reason: nil, note: sealNote, at: base), facts: bad(signatureWhy), now: base) == nil)
  }

  @Test func aSealHoldAlreadyOnFileWhenTheWaitBeginsStillCountsWhileTheSealIsBad() {
    // same start id and an old stamp: what a held supervisor leaves, since it never republishes
    let f = file(phase: "starting", reason: nil, note: sealNote, startId: "a", at: base.addingTimeInterval(-3600))
    #expect(SdkMainHold.read(f, facts: bad(signatureWhy), now: base) != nil)
  }

  /// R2-1: the supervisor outlives the app, so a start made while the app was closed leaves the seal note on file, unrepublished, after the app
  /// is back and its flag is fresh again. That is not a held app.
  @Test func aStaleSealNoteWhileTheAppSaysTheSealIsGoodIsNotAHold() {
    let f = file(phase: "starting", reason: nil, note: sealNote, startId: "a", at: base)
    #expect(SdkMainHold.read(f, facts: good(at: base.addingTimeInterval(-10)), now: base) == nil)
    #expect(SdkMainHold.read(f, facts: .init(seal: nil, why: nil), now: base) == nil, "an app that has not published yet is a wait, not a hold")
    #expect(SdkMainHold.read(f, facts: .init(seal: Data("ok \(Int(base.timeIntervalSince1970) - 500)\n".utf8), why: nil), now: base) == nil, "a stale flag with no reason")
    #expect(SdkMainHold.read(f, facts: bad(signatureWhy), now: base) != nil, "the same file with the seal really bad")
  }

  @Test func theCopyFollowsTheSealReason() {
    func sentence(_ why: String) -> String? {
      SdkMainHold.read(file(phase: "starting", reason: nil, note: sealNote, at: base), facts: bad(why), now: base)?.sentence
    }
    // signature changed or the bundle lost its hook: put the app back
    #expect(sentence(signatureWhy) == OnboardingCopy.startHeldSeal)
    #expect(sentence("this Talos app has no permission hook inside it, so a thread session's permission hook can't be found") == OnboardingCopy.startHeldSeal)
    // the app on disk is not the one running, or a hook file moved after the check: quit and open it again
    #expect(sentence("the app on disk is not the app that is running, a code object is not signed at all") == OnboardingCopy.startHeldSealRunning)
    #expect(sentence("the permission hook /x/hook.py changed after the app's signature was checked (quit and reopen Talos if it was just updated)") == OnboardingCopy.startHeldSealRunning)
    // the lock, a fact, the flag: neither reinstall nor a changed app
    #expect(sentence("the extra lock refused Main's folder: no sandbox") == OnboardingCopy.startHeldOther)
    #expect(sentence("a fact could not be written: login-env: disk full") == OnboardingCopy.startHeldOther)
    #expect(sentence("the seal flag could not be written: no space") == OnboardingCopy.startHeldOther)
    #expect(OnboardingCopy.startHeldSeal.contains("download it again") && OnboardingCopy.startHeldSealRunning.contains("Quit Talos"))
    #expect(OnboardingCopy.startHeldOther.contains("open it again") && OnboardingCopy.startHeldOther.contains("download Talos again"))
  }
}
