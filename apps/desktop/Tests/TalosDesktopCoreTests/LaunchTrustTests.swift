import CryptoKit
import Foundation
import Security
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The seal on `confirmed_launch`: an HMAC with a key that is not in desktop.json. Pure: the in-memory store; the throwaway-keychain
/// suites below use the real Keychain.
private func config(confirmed: String? = nil) -> DesktopConfig {
  var c = DesktopConfig.defaults
  c.confirmedLaunch = confirmed
  return c
}

@Suite("Launch trust: the seal")
struct LaunchTrustTests {
  private let parts = ["folder": "aaaaaaaaaaaaaaaa", "program": "bbbbbbbbbbbbbbbb", "flags": "cccccccccccccccc", "env": "dddddddddddddddd"]

  /// The stored description must be this launch's own: sealed parts that differ from the current ones are a changed launch.
  @Test func thePartsMustBeThisLaunchsToo() {
    let trust = MemoryLaunchTrust()
    var c = config()
    LaunchSeal.confirm(&c, fingerprint: "f1", parts: parts, trust: trust)
    var other = parts
    other["env"] = "eeeeeeeeeeeeeeee"
    #expect(!LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: other, trust: trust))
    #expect(!LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: [:], trust: trust))
  }

  @Test func editingTheFingerprintOrThePartsBreaksTheSeal() {
    let trust = MemoryLaunchTrust()
    var c = config()
    LaunchSeal.confirm(&c, fingerprint: "f1", parts: parts, trust: trust)
    var edited = c
    edited.confirmedLaunch = "f2"
    #expect(!LaunchSeal.isConfirmed(edited, fingerprint: "f2", parts: parts, trust: trust), "an agent rewrote the fingerprint and kept the MAC")
    edited = c
    edited.confirmedLaunchParts?["env"] = "eeeeeeeeeeeeeeee"
    #expect(!LaunchSeal.isConfirmed(edited, fingerprint: "f1", parts: parts, trust: trust), "the description is sealed too")
    edited = c
    edited.confirmedLaunchParts = nil
    #expect(!LaunchSeal.isConfirmed(edited, fingerprint: "f1", parts: parts, trust: trust))
  }

  @Test func aMissingKeyFailsClosedAndTheOwnersConfirmMakesOne() {
    let trust = MemoryLaunchTrust()
    var c = config()
    LaunchSeal.confirm(&c, fingerprint: "f1", parts: parts, trust: trust)
    trust.dropKey()
    #expect(!LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: parts, trust: trust), "no key: not confirmed")
    #expect(trust.mac("anything", createKey: false) == nil, "a verify path never makes a key")
    #expect(!trust.hasKey)
    LaunchSeal.confirm(&c, fingerprint: "f1", parts: parts, trust: trust)
    #expect(trust.hasKey && LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: parts, trust: trust))
  }

  @Test func theMacIsAnHmacSha256UnderTheStoredKeyAndNothingElseVerifies() {
    let key = SymmetricKey(size: .bits256)
    let trust = MemoryLaunchTrust(key: key)
    let m = LaunchSeal.message(fingerprint: "f1", parts: parts)
    let mac = trust.mac(m, createKey: false)
    #expect(mac == LaunchSeal.hmac(m, key: key))
    #expect(mac.map { trust.verify(m, mac: $0) } == true)
    #expect(MemoryLaunchTrust(key: SymmetricKey(size: .bits256)).verify(m, mac: mac ?? "") == false, "another key")
    for bad in ["", "zz", String(repeating: "A", count: 64), String(repeating: "g", count: 64), (mac ?? "") + "0", String((mac ?? "").dropLast())] {
      #expect(!trust.verify(m, mac: bad), "\(bad)")
    }
  }

  @Test func theMigrationClearsAnUnsealedValueOnceAndIsQuietAfterwards() {
    var c = config(confirmed: "old")
    c.confirmedLaunchParts = parts
    #expect(LaunchTrustMigration.run(&c))
    #expect(c.confirmedLaunch == nil && c.confirmedLaunchParts == nil && c.launchTrust == LaunchTrustMigration.version)
    #expect(!LaunchTrustMigration.run(&c), "a second run does nothing")
  }
}

/// After the app's signer changes (a local build, then the notarized one), the item the old signer made exists and this build may not
/// read it. Played in a throwaway keychain: the old signer's item is made by Apple's `security` tool with an empty list of trusted apps
/// (`-T ""`), so this process (any signer) cannot read it with prompts off, exactly as a build signed by someone else cannot.
@Suite("Launch trust: another signer's key", .serialized, .keychainPromptsOff)
struct LaunchTrustOtherSignerTests {
  static func otherSignersItem(service: String, account: String, keychain k: ThrowawayKeychain) throws {
    let made = try k.security(["add-generic-password", "-s", service, "-a", account, "-T", "", "-X", String(repeating: "ab", count: 32)])
    try #require(made == 0, "the other signer's item was made")
  }

  @Test func aNewSignerKeepsItsOwnKeyAndLeavesTheOldOneAlone() throws {
    let k = try ThrowawayKeychain.make("seal")
    defer { k.remove() }
    let kc = k.keychain
    let service = "com.talos.test.launch-seal.\(UUID().uuidString.lowercased())"
    try Self.otherSignersItem(service: service, account: "test", keychain: k)
    let old = KeychainItem(service: service, account: "test", keychain: kc)
    let (_, oldStatus) = old.read()
    try #require(oldStatus != errSecSuccess && oldStatus != errSecItemNotFound, "the old signer's item is there and unreadable (\(oldStatus))")

    // the new signer: the owner's confirm seals with a key of its own, and every later start of the same signer verifies it
    let store = KeychainLaunchTrust(service: service, account: "test", keychain: kc, signer: "1111111111111111")
    var c = DesktopConfig.defaults
    let parts = ["folder": "aaaaaaaaaaaaaaaa"]
    #expect(LaunchSeal.confirm(&c, fingerprint: "f1", parts: parts, trust: store), "the confirm seals, with no prompt")
    let nextStart = KeychainLaunchTrust(service: service, account: "test", keychain: kc, signer: "1111111111111111")
    #expect(LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: parts, trust: nextStart), "the next start reads the same key: no card again")
    #expect(KeychainItem(service: service, account: "test.signer-1111111111111111", keychain: kc).read().1 == errSecSuccess)
    // the old signer's item is untouched (still there, still unreadable here), and another signer does not see this one's key
    #expect(old.read().1 == oldStatus)
    let third = KeychainLaunchTrust(service: service, account: "test", keychain: kc, signer: "2222222222222222")
    #expect(!LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: parts, trust: third))
    // an ad hoc build (no signer key) makes nothing and verifies nothing: fail closed, as before
    let adHoc = KeychainLaunchTrust(service: service, account: "test", keychain: kc, signer: nil)
    #expect(adHoc.mac("m", createKey: true) == nil)
    #expect(!LaunchSeal.isConfirmed(c, fingerprint: "f1", parts: parts, trust: adHoc))
  }

  @Test func theScreenListRecordMovesToTheNewSignerToo() throws {
    let k = try ThrowawayKeychain.make("list")
    defer { k.remove() }
    let kc = k.keychain
    let service = "com.talos.test.screen-list.\(UUID().uuidString.lowercased())"
    try Self.otherSignersItem(service: service, account: "list", keychain: k)
    let keys = KeychainListKeyStore(service: service, keychain: kc, signer: "1111111111111111")
    guard case .success(let made) = keys.load(account: "list") else {
      Issue.record("the new signer could not make its own record")
      return
    }
    var next = made
    next.generation = 7
    guard case .success = keys.save(next, account: "list") else {
      Issue.record("the new signer could not save its record")
      return
    }
    guard case .success(let again) = KeychainListKeyStore(service: service, keychain: kc, signer: "1111111111111111").load(account: "list")
    else {
      Issue.record("the next start could not read the record")
      return
    }
    #expect(again.generation == 7)
    if case .success = KeychainListKeyStore(service: service, keychain: kc, signer: nil).load(account: "list") {
      Issue.record("an ad hoc build must not read or make a record past an unreadable one")
    }
  }
}
