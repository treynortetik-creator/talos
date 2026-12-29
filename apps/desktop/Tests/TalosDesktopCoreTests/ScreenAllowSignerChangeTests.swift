import CryptoKit
import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Screen allow: a signer change starts a new list")
struct ScreenAllowSignerChangeTests {
  static var other: [String: Any] { ProofKit.notesApp.merging(["bundle_id": "com.example.other"]) { _, n in n } }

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

  @Test func aScopedRecordThatHasWrittenBeforeRefusesAFileSealedByAnotherKey() throws {
    let h = TempHome()
    defer { h.cleanup() }
    let a = try signerAWrote(h)
    h.keys.set(ScreenListState(key: SymmetricKey(size: .bits256), generation: 3, scopedToSigner: true), a.account)
    let b = h.store()
    #expect(b.snapshot().unreadable && !b.snapshot().signerChanged)
    guard case .failure(.write) = b.add(ProofKit.proof(app: Self.other, cardId: "c_x")) else { Issue.record("must be refused"); return }
  }

  // MARK: review fixes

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

  @Test(arguments: ["bad signature", "six minutes old", "the lock screen"])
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
}

@Suite("Keychain list record: which answers mean another signer's item")
struct KeychainSignerResolveTests {
  static let data = KeychainListKeyStore.encode(ScreenListState(key: SymmetricKey(size: .bits256), generation: 2))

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

  @Test(arguments: [errSecAuthFailed])
  func anAccessDeniedAnswerFallsThroughToThisSignersOwnItem(status: OSStatus) {
    let a = Answers()
    a.byAccount["acct"] = (nil, status)
    a.byAccount["acct.signer-sig1"] = (Self.data, errSecSuccess)
    let r = scoped(a).resolve()
    #expect(r.item.account == "acct.signer-sig1" && r.status == errSecSuccess && r.data == Self.data)
    #expect(a.read == ["acct", "acct.signer-sig1"])
  }

  @Test func aLockedKeychainIsNotAnotherSignersItem() {
    let a = Answers()
    a.byAccount["acct"] = (nil, errSecInteractionNotAllowed)
    a.byAccount["acct.signer-sig1"] = (Self.data, errSecSuccess)
    let r = scoped(a, locked: true).resolve()
    #expect(r.item.account == "acct" && r.status == errSecInteractionNotAllowed)
  }
}
