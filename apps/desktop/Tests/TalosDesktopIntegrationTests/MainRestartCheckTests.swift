import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// `main-restart-check.json` from the real supervisor: real pty, the fake-claude fixtures, a temp home, the in-memory seal key. Nothing here
/// touches the owner's Talos home, desktop.json or Keychain.
private extension Rig {
  var checkPath: String { talosHome + "/" + MainRestartCheck.fileName }
  var requestFile: String { talosHome + "/" + AgentRequest.fileName }

  /// The file as written, or nil.
  func readCheck() -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: checkPath) else { return nil }
    return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
  }
  var willReturn: Bool? { readCheck()?["will_return"] as? Bool }
  var reasons: [String]? { readCheck()?["reasons"] as? [String] }
  var last: [String: Any]? { readCheck()?["last"] as? [String: Any] }
  var lastOutcome: String? { last?["outcome"] as? String }

  /// Five seconds on, one tick: the next write is due.
  func nextWrite() {
    clock.advance(MainRestartCheck.writeEvery)
    sup.tickNow()
  }

  /// `owner`: the phone's request through a current bridge, with the owner's proof (`writeOwnerRequest`); otherwise none, as a session's
  /// `restart_main` writes it. `extra`: more raw JSON fields (an older bridge's `,"asked_by":"owner"`).
  func request(_ id: String, ageMs: Double = 0, owner: Bool = false, extra: String = "") throws {
    if owner { return try writeOwnerRequest(id, ageMs: ageMs) }
    try writeAgentRequest(id, ageMs: ageMs, extra: extra)
  }

  func runningAfter(starts n: Int, _ timeout: Double = 20) -> Bool {
    wait(timeout) { sup.tickNow(); return starts.count >= n && isRunning(phase()) }
  }

  func audited(_ e: String) -> Int { audit.components(separatedBy: " \(e)").count - 1 }

  static func plainRig(_ scenario: String = "idle.sh") throws -> Rig {
    try Rig(.direct, scenario: scenario) { c in c.args = ["--dangerously-skip-permissions"] }
  }
}

@Suite("Main restart check: the writer", .serialized)
struct MainRestartCheckWriterTests {
  @Test func theHolderWritesAYesWithMode0600() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1), "\(r.phase()), audit: \(r.audit)")
    r.nextWrite()
    #expect(r.willReturn == true && r.reasons == [], "file: \(String(describing: r.readCheck()))")
    let st = try FileManager.default.attributesOfItem(atPath: r.checkPath)
    #expect((st[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    #expect(r.readCheck()?["v"] as? Int == 1)
    let at = try #require(r.readCheck()?["at"] as? String)
    let t = try #require(ISOTime.parse(at))
    #expect(abs(t - r.clock.wallMs() / 1000) < 5, "dated on the app's wall clock")
    #expect(r.last == nil, "no request yet")
  }
}
/// A restart request read by the app: what it does is unchanged; what came of it is in `last`.
@Suite("Main restart check: what came of a request", .serialized)
struct MainRestartCheckOutcomeTests {

  @Test func ownerStopStillWinsAndIsRecordedAsRefused() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    r.nextWrite()
    #expect(r.reasons == ["owner_stopped"])
    try r.request("c2")
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    #expect(r.starts.count == 1, "not restarted")
    #expect(r.lastOutcome == "refused" && r.last?["detail"] as? String == "owner_stopped" && r.last?["control_id"] as? String == "c2")
  }
}

/// Who asked: only a request with the owner's proof that verifies restarts as asked; any other is checked again by the app when it reads it.
@Suite("Main restart check: who asked", .serialized)
struct MainRestartCheckAskedByTests {
  /// A launch whose warning would wait for the owner (the setting is off): the check says no.
  private func heldRig() throws -> Rig {
    let r = try Rig(.direct, scenario: "dev-dialog.sh") { $0.autoConfirmRestart = false }
    r.start()
    r.expectHeldAtNeedsYou()
    r.nextWrite()
    #expect(r.willReturn == false)
    return r
  }

  @Test func theOwnersProvedRequestRestartsEvenWhenTheCheckSaysNo() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.request("o1", owner: true)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 }, "audit: \(r.audit)")
    #expect(r.audited("restart_proof_bad") == 0)
  }

  @Test func aRevokedPhoneCannotRestartMain() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.nextWrite()
    #expect(r.willReturn == true, "control: the check says yes, so only the proof can refuse")
    try r.pinPhone([rigPhone.entry(revoked: "2026-11-02T00:00:00.000Z")])
    let proof = r.ownerProof("b1")
    try r.writeAgentRequest("b1", proof: proof)
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.wait(5) { r.phonePosts.contains { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) } })
    r.sup.tickNow()
    #expect(r.starts.count == 1)
    #expect(!FileManager.default.fileExists(atPath: r.requestFile))
    #expect(r.lastOutcome == "refused" && r.last?["detail"] == nil && r.last?["control_id"] as? String == "b1")
    // nothing of the proof is in the audit log: no signature, no signed bytes, no key
    let osig = proof["osig"] as? String ?? "-"
    let signed = proof["signed_b64url"] as? String ?? "-"
    #expect(!r.audit.contains(osig) && !r.audit.contains(signed) && !r.audit.contains(rigPhone.jwk["x"] ?? "-"))
  }

  // MARK: review round 1 of the proof (Fable, 2026-11-12)

  /// Moves the app's "last request" on with a request that is refused (a proof by an unpaired key), so the next file is not dropped as the
  /// same request: what a process re-presenting an old proof would do.
  private func moveOn(_ r: Rig, _ id: String) throws {
    try r.writeAgentRequest(id, proof: r.ownerProof(id, by: TestOwner()))
    r.sup.tickNow()
    r.sup.drain()
  }

  private func settle(_ r: Rig) {
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    r.sup.tickNow()
    r.sup.drain()
  }

  /// R1-1: the used file flooded with 64 junk entries does not free a real proof: re-presented, it is refused.
  @Test func aFloodedUsedFileDoesNotFreeARealProof() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.pinPhone()
    let tap = r.ownerProof("o1")
    try r.writeAgentRequest("o1", proof: tap)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && isRunning(r.phase()) }, "audit: \(r.audit)")
    let usedPath = r.talosHome + "/restart-proofs-used.json"
    try DialogProofsUsed.encode((0..<DialogProofsUsed.keep).map { "restart|junk\($0)" }).write(to: URL(fileURLWithPath: usedPath))
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeOwnerRequest("o2")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 3 && isRunning(r.phase()) }, "audit: \(r.audit)")
    #expect(DialogProofsUsed.read(path: usedPath).suffix(2).allSatisfy { !$0.contains("junk") }, "the app's own lead the file")
    unlink(r.talosHome + "/restart-proof-mark.json")
    try moveOn(r, "x1")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeAgentRequest("o1", proof: tap)
    settle(r)
    #expect(r.starts.count == 3, "replayed after the flood: \(r.audit)")
  }

  /// R1-4: the app relaunched and the used file and the mark deleted: a proof signed before this launch is not the owner's word. It goes the
  /// agent's way, and the owner is told why in the Mac's own line.
  @Test func aRelaunchWithTheStoreDeletedDoesNotTakeAnOldProofAsTheOwners() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    try r.pinPhone()
    let tap = r.ownerProof("o1")
    r.sup.detach()  // the app quits before reading it
    unlink(r.talosHome + "/restart-proofs-used.json")
    unlink(r.talosHome + "/restart-proof-mark.json")
    r.clock.advance(2)
    let s2 = r.makeSupervisor()
    try r.writeAgentRequest("o1", proof: tap)  // a fresh file, after the launch; the proof inside is from before it
    s2.tickNow()
    s2.drain()
    usleep(300_000)
    s2.tickNow()
    s2.drain()
    #expect(!r.audit.contains("proof=owner"), "taken as the owner's after a relaunch: \(r.audit)")
    #expect(r.wait(5) { r.phonePosts.contains { $0.contains("Your phone's restart request was signed before this app started") } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("did not verify") })
  }

  /// A proof that verified but could not be recorded as used is not taken as the owner's: the agent's way, refused here on the check's no.
  @Test func aProofThatCannotBeRecordedGoesTheAgentsWay() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.talosHome + "/restart-proofs-used.json", withIntermediateDirectories: true)
    try r.writeOwnerRequest("o1")
    settle(r)
    #expect(r.starts.count == 1, "restarted as the owner's: \(r.audit)")
  }
}
/// Review round 3: what a refusal line held for a running post may and may not do. The first line's `talos-app post` stays running while
/// `$FAKE_POST_LOG.hold` exists (the fake `talos-app`), so each step happens while it runs.
@Suite("Main restart check: review round 3", .serialized)
struct MainRestartCheckRound3Tests {
  /// Main stopped by the owner: every request is refused (`owner_stopped`), each with its refusal line.
  private func stoppedRig() throws -> Rig {
    let r = try Rig.plainRig()
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    return r
  }

  private func settle(_ r: Rig) {
    for _ in 0..<10 {
      r.clock.advance(30)
      r.sup.tickNow()
    }
    r.sup.drain()
    usleep(300_000)
  }

  /// A forged proof's alert has its own line kind and its own 120 s: a routine refusal line that went a moment before must not make
  /// the alert "spaced" and drop it.
  @Test func aForgedProofAlertGoesEvenWhenARoutineRefusalLineWentSecondsBefore() throws {
    let r = try stoppedRig()
    defer { r.teardown() }
    try r.pinPhone()
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.count == 1 }, "c1's routine refusal line: \(r.phonePosts)")
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains(" post ok=") }, "audit: \(r.audit)")
    r.clock.advance(10)  // inside the 120 s of the refusal kind
    try r.writeAgentRequest("c2", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(
      r.wait(20) { r.sup.tickNow(); return r.phonePosts.contains { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) } },
      "the forged-proof alert never reached the phone: \(r.phonePosts), audit: \(r.audit)")
    // its own 120 s: a second forged proof inside them is still spaced. c2's post must have ended first (then c3 is judged against the
    // mark at once); else c3 is held for it and `settle`'s 30 s clock steps carry the release past the 120 s (the flake of #2106).
    #expect(r.wait(20) { r.sup.tickNow(); return r.audit.components(separatedBy: " post ok=").count - 1 == 2 }, "audit: \(r.audit)")
    r.clock.advance(10)
    try r.writeAgentRequest("c3", proof: r.ownerProof("other"))
    r.sup.tickNow()
    settle(r)
    #expect(r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 1, "\(r.phonePosts)")
  }
}
