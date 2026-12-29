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

  @Test func aStopOfTheStartAttemptAlreadyOnFileWhenTheWaitBeganIsOldHoweverFreshItsStamp() {
    #expect(SdkMainStop.read(file(startId: "a", at: base), notBefore: base, ignoringStartId: "a") == nil)
    #expect(SdkMainStop.read(file(startId: "b", at: base), notBefore: base, ignoringStartId: "a")?.startId == "b")
    #expect(SdkMainStop.read(file(at: base), notBefore: base, ignoringStartId: "a")?.reason == "start_failed", "no id on file: the time rule decides")
    #expect(SdkMainStop.startId(of: file(startId: "c", at: base)) == "c" && SdkMainStop.startId(of: nil) == nil)
  }

  private let sealNote = "the host seal is not intact (the app says: the Talos app's code signature does not check out (a sealed resource is missing or invalid, -67054), so its permission hook can't be trusted)"
  private func bad(_ why: String) -> SdkMainHold.SealFacts { .init(seal: nil, why: why) }
  private let signatureWhy = "the Talos app's code signature does not check out (a sealed resource is missing or invalid, -67054), so its permission hook can't be trusted"

  @Test func aSealHoldNeedsTheStartingPhaseTheSealNoteAndABadSealNow() {
    let held = SdkMainHold.read(file(phase: "starting", reason: nil, note: sealNote, startId: "b", at: base), facts: bad(signatureWhy), now: base)
    #expect(held?.sentence == OnboardingCopy.startHeldSeal)
    #expect(held?.sentence.contains("67054") == false, "plain words, no code")
    let other = file(phase: "starting", reason: nil, note: "Main is waiting for its previous process group to stop.", at: base)
    #expect(SdkMainHold.read(other, facts: bad(signatureWhy), now: base) == nil, "a passing wait stays a wait")
    #expect(SdkMainHold.read(file(phase: "running", reason: nil, note: sealNote, at: base), facts: bad(signatureWhy), now: base) == nil)
  }

  private func login(startId: String?, at: Date?) -> Data {
    var o: [String: Any] = ["phase": "stopped", "stopReason": "start_failed", "needsYou": ["kind": "dialog", "dialog": "login"]]
    if let startId { o["startId"] = startId }
    if let at { o["supervisor"] = ["pid": 1, "updated": ISO8601DateFormatter().string(from: at)] }
    return (try? JSONSerialization.data(withJSONObject: o)) ?? Data()
  }

  @Test func aLoginOnFileCountsOnlyWhenALaunchOfThisStartWroteIt() {
    func out(_ d: Data, notBefore: Date? = nil, old: String? = nil) -> Bool { SdkMainStop.signedOut(d, notBefore: notBefore, ignoringStartId: old) }
    #expect(out(login(startId: "new", at: base), notBefore: base, old: "old"), "a launch after this start's mark said so")
    #expect(!out(login(startId: "old", at: base), notBefore: base, old: "old"), "the old launch's login, republished with a fresh stamp")
    #expect(!out(login(startId: "new", at: base.addingTimeInterval(-60)), notBefore: base, old: "old"), "written before this start began")
    #expect(!out(login(startId: nil, at: base), notBefore: base, old: "old"), "no launch id: no launch is proven")
    #expect(!out(login(startId: "new", at: nil), notBefore: base, old: "old"), "no readable time cannot be proven to be this start's")
    #expect(out(login(startId: "first", at: base), notBefore: base, old: nil), "nothing was on file before: any launch is new")
  }
}
