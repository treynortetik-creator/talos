import CryptoKit
import Foundation
import Testing

@testable import TalosDesktopCore

/// #333: after the app's signer changes, the seal key the earlier build kept is not this build's to read. Allow then starts a new,
/// empty list and says so once; every other reason a list does not check out is still refused.
@Suite("Screen allow: a signer change starts a new list")
struct ScreenAllowSignerChangeTests {
  static var other: [String: Any] { ProofKit.notesApp.merging(["bundle_id": "com.example.other"]) { _, n in n } }

  /// A list written by the earlier signer (A), with its record then unreadable to this build (B).
  func signerAWrote(_ h: TempHome, _ first: ScreenAllowProof = ProofKit.proof()) throws -> ScreenAllowStore {
    let a = h.store()
    _ = try a.add(first).get()
    return a
  }

  @Test func theKeychainRefusingThisBuildStartsAnEmptyListWithTheNewAppAndSaysSoOnce() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let earlier = ProofKit.proof()
    let a = try signerAWrote(h, earlier)
    let account = a.account
    h.keys.foreign.insert(account)
    let b = h.store()
    #expect(b.snapshot().signerChanged && b.snapshot().unreadable)
    #expect(ScreenAllowedAppsModel(store: b).notes == [ScreenAllowedAppsModel.signerChangedLine])
    let added = try b.addWithNotice(ProofKit.proof(app: Self.other, cardId: "c_new")).get()
    let app = added.app
    #expect(app.bundleID == "com.example.other")
    #expect(b.allowedApps() == [app], "the earlier approval is not carried over")
    #expect(h.keys.madeOwn == 1)
    #expect(added.notice == ScreenAllowStore.signerChangedLine, "the notice comes back with the add itself")
    // the next Allow on the new list starts nothing and says nothing
    let again = try b.addWithNotice(ProofKit.proof(cardId: "c_again")).get()
    #expect(h.keys.madeOwn == 1 && again.notice == nil, "said once")
    // the old approval cannot come back from the old file's copy
    #expect(b.add(earlier) == .failure(.proof(.removed)))
  }

  @Test func aRecordMadeForThisBuildAfterTheFileWasSealedIsTheSameSignerChange() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let a = try signerAWrote(h)
    // the real store's answer for signer B: its own fresh record (generation 0), beside A's
    h.keys.set(ScreenListState(key: SymmetricKey(size: .bits256), generation: 0, scopedToSigner: true), a.account)
    let b = h.store()
    #expect(b.snapshot().signerChanged)
    let added = try b.addWithNotice(ProofKit.proof(app: Self.other, cardId: "c_new")).get()
    #expect(b.allowedApps() == [added.app])
    #expect(added.notice == ScreenAllowStore.signerChangedLine)
    #expect(!b.snapshot().unreadable)
  }

  @Test func settingsSaysTheSignerLineAndStartANewListStillWorks() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let a = try signerAWrote(h)
    h.keys.foreign.insert(a.account)
    let b = h.store()
    let m = ScreenAllowedAppsModel(store: b)
    #expect(m.unreadable && m.notes == [ScreenAllowedAppsModel.signerChangedLine])
    // before any new list exists, Settings must not say one was started
    #expect(
      m.notes == [
        "This Mac's allowed-apps list was made by an earlier build of Talos and can't be read. Allowing an app starts a new list; apps you allowed before need allowing again."
      ])
    #expect(!m.notes[0].contains("was started"))
    m.startNewList()
    #expect(m.notes == [ScreenAllowedAppsModel.empty] && !m.unreadable && m.error == nil)
  }

  @Test func aMacMismatchWhileTheKeyReadsFineIsStillRefusedAndNothingStarts() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = try signerAWrote(h)
    // the record is this build's own and has written before; the file is sealed with another key
    var st = try #require(h.keys.state(s.account))
    st.key = SymmetricKey(size: .bits256)
    h.keys.set(st, s.account)
    #expect(s.snapshot().unreadable && !s.snapshot().signerChanged)
    guard case .failure(.write(let why)) = s.add(ProofKit.proof(app: Self.other, cardId: "c_x")) else { Issue.record("must be refused"); return }
    #expect(why.contains("doesn't check out"))
    #expect(h.keys.madeOwn == 0)
    #expect(h.keys.state(s.account)?.generation == st.generation, "no new list was started")
  }

  @Test func aScopedRecordThatHasWrittenBeforeRefusesAFileSealedByAnotherKey() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let a = try signerAWrote(h)
    h.keys.set(ScreenListState(key: SymmetricKey(size: .bits256), generation: 3, scopedToSigner: true), a.account)
    let b = h.store()
    #expect(b.snapshot().unreadable && !b.snapshot().signerChanged)
    guard case .failure(.write) = b.add(ProofKit.proof(app: Self.other, cardId: "c_x")) else { Issue.record("must be refused"); return }
  }

  @Test func anOldGenerationOrBadJSONWhileTheKeyReadsFineIsStillRefused() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = try signerAWrote(h)
    let saved = try Data(contentsOf: URL(fileURLWithPath: h.listPath))
    _ = try s.add(ProofKit.proof(app: Self.other, cardId: "c_two")).get()
    _ = try s.add(ProofKit.proof(cardId: "c_three")).get()
    try saved.write(to: URL(fileURLWithPath: h.listPath))  // two changes back
    #expect(s.snapshot().unreadable && !s.snapshot().signerChanged)
    guard case .failure(.write) = s.add(ProofKit.proof(app: Self.other, cardId: "c_x")) else { Issue.record("old generation"); return }
    try Data("not json".utf8).write(to: URL(fileURLWithPath: h.listPath))
    guard case .failure(.write) = s.add(ProofKit.proof(app: Self.other, cardId: "c_y")) else { Issue.record("bad json"); return }
    #expect(h.keys.madeOwn == 0)
  }

  @Test func aMissingFileAfterAWrittenGenerationIsStillRefused() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = try signerAWrote(h)
    try FileManager.default.removeItem(atPath: h.listPath)
    #expect(s.snapshot().unreadable && !s.snapshot().signerChanged)
    guard case .failure(.write) = s.add(ProofKit.proof(app: Self.other, cardId: "c_x")) else { Issue.record("missing file"); return }
    #expect(h.keys.madeOwn == 0)
  }

  @Test func otherKeychainFailuresAreNotASignerChange() {
    let unlocked = { false }
    #expect(KeychainListKeyStore.kind(errSecAuthFailed, locked: unlocked) == .notReadableByThisBuild)
    #expect(KeychainListKeyStore.kind(errSecNoAccessForItem, locked: unlocked) == .notReadableByThisBuild)
    #expect(KeychainListKeyStore.kind(errSecInteractionNotAllowed, locked: unlocked) == .notReadableByThisBuild)
    #expect(KeychainListKeyStore.kind(errSecInteractionNotAllowed, locked: { true }) == .other, "a locked keychain is not another signer")
    #expect(KeychainListKeyStore.kind(errSecUserCanceled, locked: unlocked) == .other)
    #expect(KeychainListKeyStore.kind(errSecDuplicateItem, locked: unlocked) == .other)
    #expect(KeychainListKeyStore.kind(errSecNotAvailable, locked: unlocked) == .other)
    #expect(KeychainListKeyStore.kind(errSecIO, locked: unlocked) == .other)
  }

  @Test func aKeyStoreThatCannotBeReadAtAllForAnotherReasonStaysRefused() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let s = h.store()
    h.keys.failure = "disk full"
    guard case .failure(.write) = s.add(ProofKit.proof()) else { Issue.record("must be refused"); return }
    #expect(h.keys.madeOwn == 0)
  }

  // MARK: review fixes

  /// A clock the test moves.
  final class Clock: @unchecked Sendable {
    var ms: Double
    init(_ ms: Double = Date().timeIntervalSince1970 * 1000) { self.ms = ms }
    func iso() -> String { ISOTime.string(ms / 1000) }
  }

  @Test func anApprovalTheOwnerRemovedDoesNotComeBackAfterASignerChange() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let clock = Clock()
    let a = h.store(now: { clock.ms })
    let p = ProofKit.proof(ts: clock.iso())
    _ = try a.add(p).get()
    try a.remove(bundleID: "com.example.notes")  // the owner removed it; only A's record remembers that
    h.keys.foreign.insert(a.account)  // build B cannot read A's record
    clock.ms += 10 * 60_000  // ten minutes on, still inside the old tap's 25 hours
    let b = h.store(now: { clock.ms })
    let before = try Data(contentsOf: URL(fileURLWithPath: h.listPath))
    #expect(b.addWithNotice(p) == .failure(.proof(.time)), "an old tap is not the trigger")
    #expect(try Data(contentsOf: URL(fileURLWithPath: h.listPath)) == before && h.keys.madeOwn == 0)
    #expect(b.allowedApps().isEmpty)
    // a fresh owner tap on B works
    let fresh = try b.addWithNotice(ProofKit.proof(cardId: "c_fresh", ts: clock.iso())).get()
    #expect(fresh.app.bundleID == "com.example.notes" && fresh.notice == ScreenAllowStore.signerChangedLine)
    // and the old tap never passes later either: it was signed before this list started
    #expect(b.add(p) == .failure(.proof(.time)))
    #expect(b.allowedApps().count == 1)
  }

  @Test func aTapSignedBeforeTheListStartedIsRefusedOnEveryAddAndEveryRead() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let clock = Clock()
    let s = h.store(now: { clock.ms })
    let old = ProofKit.proof(ts: clock.iso())
    _ = try s.add(old).get()
    #expect(s.allowedApps().count == 1)
    // the record says this list started a minute after the tap was signed
    var st = try #require(h.keys.state(s.account))
    st.since = clock.ms + 60_000
    h.keys.set(st, s.account)
    #expect(s.snapshot().apps.isEmpty && s.snapshot().unverified == 1, "a read refuses it")
    clock.ms += 120_000
    #expect(s.add(ProofKit.proof(app: Self.other, cardId: "c_o", ts: ISOTime.string(clock.ms / 1000 - 90))) == .failure(.proof(.time)))
    _ = try s.add(ProofKit.proof(app: Self.other, cardId: "c_n", ts: clock.iso())).get()
    #expect(s.allowedApps().map(\.bundleID) == ["com.example.other"])
  }

  @Test func theStartTimeIsKeptInTheRecordAndSurvivesItsEncoding() {
    let st = ScreenListState(key: SymmetricKey(size: .bits256), generation: 4, removed: ["ab"], since: 1_800_000_123_456)
    let back = KeychainListKeyStore.decode(KeychainListKeyStore.encode(st))
    #expect(back?.since == 1_800_000_123_456 && back?.generation == 4)
    let noSince = KeychainListKeyStore.decode(Data(#"{"v":1,"key":"\#(Data(count: 32).base64EncodedString())","generation":1}"#.utf8))
    #expect(noSince?.since == 0, "a record made before this field has none")
  }

  @Test func aStartNewListFromSettingsAlsoRefusesEveryEarlierTap() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let clock = Clock()
    let s = h.store(now: { clock.ms })
    let old = ProofKit.proof(ts: clock.iso())
    _ = try s.add(old).get()
    clock.ms += 60_000
    try s.startNewList()
    #expect(h.keys.state(s.account)?.since == clock.ms)
    #expect(s.add(old) == .failure(.proof(.removed)))
    #expect(s.add(ProofKit.proof(cardId: "c_late", ts: ISOTime.string(clock.ms / 1000 - 30))) == .failure(.proof(.time)))
  }

  @Test(arguments: [
    "wrong device", "bad signature", "expired", "six minutes old", "not a card.resolve", "the lock screen",
  ])
  func aTapThatFailsOnASignerChangedListLeavesTheOldFileAndRecordAloneAndSaysNothing(why: String) throws {
    let h = TempHome()
    defer { h.cleanup() }
    let clock = Clock()
    let a = h.store(now: { clock.ms })
    _ = try a.add(ProofKit.proof(ts: clock.iso())).get()
    h.keys.foreign.insert(a.account)
    let b = h.store(now: { clock.ms })
    let before = try Data(contentsOf: URL(fileURLWithPath: h.listPath))
    let gen = h.keys.state(a.account)?.generation
    let denied = Self.other.merging(["bundle_id": "com.apple.loginwindow"]) { _, n in n }
    let bad: ScreenAllowProof
    switch why {
    case "wrong device": bad = ProofKit.proof(cardId: "c_b", ts: clock.iso(), signer: ProofKit.stranger)
    case "bad signature": bad = ProofKit.proof(cardId: "c_b", ts: clock.iso(), signer: ProofKit.stranger, claimDevice: ProofKit.device)
    case "expired": bad = ProofKit.proof(cardId: "c_b", ts: ISOTime.string(clock.ms / 1000 - 3 * 86400))
    case "six minutes old": bad = ProofKit.proof(cardId: "c_b", ts: ISOTime.string(clock.ms / 1000 - 360))
    case "not a card.resolve": bad = ProofKit.proof(cardId: "c_b", action: "kill", ts: clock.iso())
    default: bad = ProofKit.proof(app: denied, cardId: "c_b", ts: clock.iso())
    }
    guard case .failure(.proof) = b.addWithNotice(bad) else { Issue.record("\(why): must be refused"); return }
    #expect(try Data(contentsOf: URL(fileURLWithPath: h.listPath)) == before, "\(why): the A-sealed file is untouched")
    #expect(h.keys.madeOwn == 0 && h.keys.state(a.account)?.generation == gen, "\(why): no record was made or changed")
    #expect(b.snapshot().signerChanged && b.snapshot().unreadable, "\(why): the list is still waiting for a real tap")
    // no pending notice either: the next good tap carries the notice exactly once, and nothing else does
    let good = try b.addWithNotice(ProofKit.proof(app: Self.other, cardId: "c_good", ts: clock.iso())).get()
    #expect(good.notice == ScreenAllowStore.signerChangedLine, "\(why)")
    #expect(try b.addWithNotice(ProofKit.proof(cardId: "c_next", ts: clock.iso())).get().notice == nil)
  }

  @Test func theAllowReplyOnTheSocketCarriesTheNoticeExactlyOnce() async throws {
    let h = TempHome()
    defer { h.cleanup() }
    let a = try signerAWrote(h)
    h.keys.foreign.insert(a.account)
    let store = h.store()
    let p = ScreenProtocol(service: Fx.core(), allowList: store, signing: FakeSigning(), store: store)
    func ask(_ id: String, _ proof: ScreenAllowProof) async -> [String: Any] {
      let line = try! JSONSerialization.data(withJSONObject: ["v": 1, "id": id, "op": "allow", "proof": proof.json] as [String: Any])
      return (try? JSONSerialization.jsonObject(with: await p.answer(line))) as? [String: Any] ?? [:]
    }
    let first = await ask("1", ProofKit.proof(app: Self.other, cardId: "c_one"))
    #expect(first["ok"] as? Bool == true && first["notice"] as? String == ScreenAllowStore.signerChangedLine)
    let second = await ask("2", ProofKit.proof(cardId: "c_two"))
    #expect(second["ok"] as? Bool == true && second["notice"] == nil, "said once")
  }
}

/// #333 R1-3: what the Keychain answers decides whether a signer's own record is looked for; a test answers for it.
@Suite("Keychain list record: which answers mean another signer's item")
struct KeychainSignerResolveTests {
  static let data = KeychainListKeyStore.encode(ScreenListState(key: SymmetricKey(size: .bits256), generation: 2))

  /// A reader that answers per account and notes which items were read.
  final class Answers: @unchecked Sendable {
    var byAccount: [String: (Data?, OSStatus)] = [:]
    private(set) var read: [String] = []
    func reader() -> (KeychainItem) -> (Data?, OSStatus) {
      { item in
        self.read.append(item.account)
        return self.byAccount[item.account] ?? (nil, errSecItemNotFound)
      }
    }
  }

  func scoped(_ a: Answers, locked: Bool = false) -> SignerScopedItem {
    SignerScopedItem(service: "test.service", account: "acct", signer: "sig1", reader: a.reader(), locked: { locked })
  }

  @Test(arguments: [errSecAuthFailed, errSecNoAccessForItem, errSecInteractionNotAllowed])
  func anAccessDeniedAnswerFallsThroughToThisSignersOwnItem(status: OSStatus) {
    let a = Answers()
    a.byAccount["acct"] = (nil, status)
    a.byAccount["acct.signer-sig1"] = (Self.data, errSecSuccess)
    let r = scoped(a).resolve()
    #expect(r.item.account == "acct.signer-sig1" && r.status == errSecSuccess && r.data == Self.data)
    #expect(a.read == ["acct", "acct.signer-sig1"])
  }

  @Test(arguments: [errSecIO, errSecNotAvailable, errSecUserCanceled, errSecDuplicateItem, errSecAllocate])
  func anyOtherFailureStaysWithTheSameItemAndMakesNoSecondRecord(status: OSStatus) {
    let a = Answers()
    a.byAccount["acct"] = (nil, status)
    a.byAccount["acct.signer-sig1"] = (Self.data, errSecSuccess)
    let r = scoped(a).resolve()
    #expect(r.item.account == "acct" && r.status == status && r.data == nil)
    #expect(a.read == ["acct"], "this signer's own item was not even looked at")
  }

  @Test func aLockedKeychainIsNotAnotherSignersItem() {
    let a = Answers()
    a.byAccount["acct"] = (nil, errSecInteractionNotAllowed)
    a.byAccount["acct.signer-sig1"] = (Self.data, errSecSuccess)
    let r = scoped(a, locked: true).resolve()
    #expect(r.item.account == "acct" && r.status == errSecInteractionNotAllowed)
  }

  @Test func loadReportsTheScopedFlagFromWhichItemWasChosen() throws {
    let plain = Answers()
    plain.byAccount["acct"] = (Self.data, errSecSuccess)
    let s1 = KeychainListKeyStore(service: "test.service", signer: "sig1", reader: plain.reader(), locked: { false })
    #expect(try s1.load(account: "acct").get().scopedToSigner == false)

    let other = Answers()
    other.byAccount["acct"] = (nil, errSecAuthFailed)
    other.byAccount["acct.signer-sig1"] = (Self.data, errSecSuccess)
    let s2 = KeychainListKeyStore(service: "test.service", signer: "sig1", reader: other.reader(), locked: { false })
    let st = try s2.load(account: "acct").get()
    #expect(st.scopedToSigner && st.generation == 2)
  }

  @Test func aTransientErrorOnTheSameSignerIsAFailureNotAFreshRecord() {
    let a = Answers()
    a.byAccount["acct"] = (nil, errSecIO)
    let s = KeychainListKeyStore(service: "test.service", signer: "sig1", reader: a.reader(), locked: { false })
    guard case .failure(let e) = s.load(account: "acct") else { Issue.record("must fail, not make a record"); return }
    #expect(e.kind == .other)
    #expect(a.read == ["acct"])
  }
}
