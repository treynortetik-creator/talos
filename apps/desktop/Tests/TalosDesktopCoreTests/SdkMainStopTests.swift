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

  // #1432: the helper's published phase, for the menu, and its sign-in refusal, for setup
  @Test func theHelpersStoppedPhaseIsReadAndNothingElseIs() {
    func d(_ s: String) -> Data? { Data(s.utf8) }
    #expect(SdkMainStop.helperStopped(d(#"{"phase":"stopped","stopReason":"user"}"#)))
    #expect(SdkMainStop.helperStopped(d(#"{"phase":"stopped"}"#)))
    #expect(!SdkMainStop.helperStopped(d(#"{"phase":"running"}"#)))
    #expect(!SdkMainStop.helperStopped(d(#"{"phase":"starting"}"#)))
    #expect(!SdkMainStop.helperStopped(d("{ torn")) && !SdkMainStop.helperStopped(d("[]")) && !SdkMainStop.helperStopped(nil))
  }

  // #1786: a real stuck Main (the helper's `needsYou: stuck`) counts for the menu bar only while the helper's stamp is fresh
  @Test func aStuckMainCountsOnlyWhileTheHelpersStampIsFresh() {
    func d(_ s: String) -> Data? { Data(s.utf8) }
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    func stamp(_ ago: Double) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(-ago)) }
    func file(_ needs: String, ago: Double, phase: String = "running") -> Data? {
      d(#"{"phase":"\#(phase)","needsYou":\#(needs),"supervisor":{"pid":1,"updated":"\#(stamp(ago))"}}"#)
    }
    #expect(SdkMainStop.helperStuck(file(#"{"kind":"stuck"}"#, ago: 3), now: now))
    #expect(SdkMainStop.helperStuck(file(#"{"kind":"stuck"}"#, ago: 19), now: now))
    #expect(!SdkMainStop.helperStuck(file(#"{"kind":"stuck"}"#, ago: 21), now: now), "a dead helper's old stuck is not now")
    #expect(SdkMainStop.helperStuck(file(#"{"kind":"stuck"}"#, ago: -10), now: now), "a clock set back a little counts as fresh")
    #expect(!SdkMainStop.helperStuck(file(#"{"kind":"stuck"}"#, ago: -300), now: now), "a stamp far ahead is not proof of anything")
    #expect(!SdkMainStop.helperStuck(file(#"{"kind":"dialog","dialog":"login"}"#, ago: 1), now: now), "another kind is not this")
    #expect(!SdkMainStop.helperStuck(file(#"{"kind":"stuck"}"#, ago: 1, phase: "stopped"), now: now))
    #expect(!SdkMainStop.helperStuck(d(#"{"phase":"running","needsYou":{"kind":"stuck"}}"#), now: now), "no stamp: not proven current")
    #expect(!SdkMainStop.helperStuck(d(#"{"phase":"running"}"#), now: now))
    #expect(!SdkMainStop.helperStuck(d("{ torn"), now: now) && !SdkMainStop.helperStuck(nil, now: now))
  }

  @Test func theMenuCountsAHelperStuckOnlyWithMainOnTheSdk() {
    #expect(SdkMainStop.menuNeedsYou(own: false, onSdk: true, helperStuck: true))
    #expect(!SdkMainStop.menuNeedsYou(own: false, onSdk: false, helperStuck: true))
    #expect(!SdkMainStop.menuNeedsYou(own: false, onSdk: true, helperStuck: false))
    #expect(SdkMainStop.menuNeedsYou(own: true, onSdk: false, helperStuck: false))
  }

  @Test func theOwnersStopMarkerIsToldFromAnAgentsAndFromNone() {
    func d(_ s: String) -> Data? { Data(s.utf8) }
    #expect(SdkMainStop.ownerStopMarker(d("stopped\n")))
    #expect(SdkMainStop.ownerStopMarker(d("")), "an unreadable or empty marker is the owner's, as the helper reads it")
    #expect(!SdkMainStop.ownerStopMarker(d("stopped-by: agent session\n")))
    #expect(!SdkMainStop.ownerStopMarker(d("x\nstopped-by: agent terminal\n")))
    #expect(!SdkMainStop.ownerStopMarker(nil), "no file, no owner stop")
  }

  @Test func restartIsEnabledOnTheSdkWhileTheHelperIsStopped() {
    func on(running: Bool, stopped: Bool) -> Bool {
      RestartAgentMenu.enabled(configured: true, onSdk: true, sdkMainRunning: running, helperStopped: stopped, sessionIsUp: false, holdsSessionLock: false)
    }
    #expect(on(running: false, stopped: true))
    #expect(on(running: true, stopped: false))
    #expect(!on(running: false, stopped: false), "nothing known to restart")
    #expect(!RestartAgentMenu.enabled(configured: false, onSdk: true, helperStopped: true, sessionIsUp: false, holdsSessionLock: false))
  }

  @Test func aSignInRefusalIsToldByTheNeedsYouLoginDialog() {
    func d(_ s: String) -> Data? { Data(s.utf8) }
    func out(_ s: String?) -> Bool { SdkMainStop.signedOut(s.map { Data($0.utf8) }, notBefore: nil, ignoringStartId: nil) }
    #expect(out(#"{"phase":"stopped","startId":"a","needsYou":{"kind":"dialog","dialog":"login"}}"#))
    #expect(!out(#"{"phase":"stopped","startId":"a","needsYou":{"kind":"stuck"}}"#))
    #expect(!out(#"{"phase":"stopped","startId":"a","needsYou":{"kind":"dialog","dialog":"trust"}}"#))
    #expect(!out(#"{"phase":"stopped"}"#) && !out("{ torn") && !out(nil))
  }

  /// #1432 R1-1: a login wanted in the file counts for THIS start only when a launch after it wrote it. Every launch clears `needsYou` and
  /// mints a new `startId`; the supervisor restamps `updated` at each republish, so the stamp alone proves nothing.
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

  @Test func theStartAttemptOnFileIsReadInAnyPhase() {
    #expect(SdkMainStop.anyStartId(of: Data(#"{"phase":"starting","startId":"x"}"#.utf8)) == "x")
    #expect(SdkMainStop.anyStartId(of: Data(#"{"phase":"running"}"#.utf8)) == nil && SdkMainStop.anyStartId(of: nil) == nil)
  }

  /// R1-5: the owner-stop sentence needs the owner's marker AND the helper's own refusal; a plain failure while a marker stands is not it.
  @Test func theOwnerStopSentenceNeedsTheMarkerAndTheHelpersRefusal() {
    // #1487 R1-5: a pty merges stderr into the output, so a warning (and colour escapes) can come before the helper's line
    let warned = "(node:7) ExperimentalWarning: something\r\n\u{1B}[33m" + SuperviseAgent.ownerStoppedRefusal + "; he can start it from the phone\u{1B}[0m\r\n"
    #expect(SupervisorNotice.sdkStartFailure(note: warned, marker: Data("stopped\n".utf8)) == SupervisorNotice.sdkStartOwnerStopped)
    #expect(SupervisorNotice.sdkStartFailure(note: "see " + SuperviseAgent.ownerStoppedRefusal, marker: Data("stopped\n".utf8)) == SupervisorNotice.sdkStartNotSent)
    let owner = Data("stopped\n".utf8), agent = Data("stopped-by: agent session\n".utf8)
    let refusal = SuperviseAgent.ownerStoppedRefusal + "; he can start it from the phone"
    #expect(SupervisorNotice.sdkStartFailure(note: refusal, marker: owner) == SupervisorNotice.sdkStartOwnerStopped)
    #expect(SupervisorNotice.sdkStartFailure(note: SuperviseAgent.noSupervisorLine + " (start it with: x)", marker: owner) == SupervisorNotice.sdkStartNotSent)
    #expect(SupervisorNotice.sdkStartFailure(note: "timed out", marker: owner) == SupervisorNotice.sdkStartNotSent)
    #expect(SupervisorNotice.sdkStartFailure(note: refusal, marker: agent) == SupervisorNotice.sdkStartNotSent)
    #expect(SupervisorNotice.sdkStartFailure(note: refusal, marker: nil) == SupervisorNotice.sdkStartNotSent)
  }

  /// Both sides say the same words: the TS CLI's two lines are the Swift constants' text (apps/bridge/test/supervisor pins them too).
  @Test func theHelpersTwoLinesAreTheTextTheTsCliWrites() throws {
    let cli = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("bridge/src/supervisor/cli.ts")
    let text = try String(contentsOf: cli, encoding: .utf8)
    #expect(text.contains("'\(SuperviseAgent.ownerStoppedRefusal)"), "cli.ts no longer says the owner-stop refusal the app looks for")
    #expect(text.contains("`\(SuperviseAgent.noSupervisorLine)"), "cli.ts no longer says the no-supervisor line the app looks for")
  }
}
