import CryptoKit
import Foundation
import Security
import Testing
@testable import TalosDesktopCore

/// R1-1: the launch seal's key is looked for in ONE keychain, by path, and its other-signer evidence comes from that item's access list.
@Suite("Launch seal key: pinned to one keychain", .serialized, .keychainPromptsOff)
struct KeychainPinnedTests {
  private func trust(_ k: ThrowawayKeychain, service: String, team: String? = "TEAMAAAAAA", signer: String? = "sig1") -> KeychainLaunchTrust {
    KeychainLaunchTrust(service: service, keychain: k.keychain, signer: signer, team: team)
  }

  /// A keychain put first in the search list answers nothing: an item (and a key) there is not seen by a trust pinned to another.
  @Test func aDecoyKeychainsKeyIsNeverUsed() throws {
    let real = try ThrowawayKeychain.make("real")
    let decoy = try ThrowawayKeychain.make("decoy")
    defer {
      real.remove()
      decoy.remove()
    }
    let service = "com.talos.test.launch-seal.\(UUID().uuidString.lowercased())"
    // the decoy holds a key the "agent" knows
    let known = Data(repeating: 9, count: 32)
    #expect(KeychainItem(service: service, account: KeychainLaunchTrust.account, keychain: decoy.keychain).add(known) == errSecSuccess)
    let msg = "m"
    let forged = LaunchSeal.hmac(msg, key: SymmetricKey(data: known))
    let pinned = trust(real, service: service)
    #expect(pinned.keyState() == .missing, "the decoy's item is not seen")
    #expect(!pinned.verify(msg, mac: forged), "a MAC under the decoy's key does not verify")
    let onDecoy = trust(decoy, service: service)
    #expect(onDecoy.verify(msg, mac: forged), "control: the same MAC verifies where that key is")
    // and a key made now is made in the pinned keychain only
    #expect(pinned.mac(msg, createKey: true) != nil)
    #expect(KeychainItem(service: service, account: KeychainLaunchTrust.account, keychain: real.keychain).read().1 == errSecSuccess)
  }

  /// R2-2: the other signer's key item must carry `teamid:<our team>` in its partition list. Seam: the list an item would hold.
  @Test func theTeamsAreTheOnesThePartitionListNames() throws {
    let k = try ThrowawayKeychain.make("acl")
    defer { k.remove() }
    let service = "com.talos.test.launch-seal.\(UUID().uuidString.lowercased())"
    func with(_ list: [String]?) -> Set<String>? {
      KeychainLaunchTrust(service: service, keychain: k.keychain, signer: "sig1", team: "TEAMAAAAAA", partitions: { _ in list }).aclTeams()
    }
    #expect(with(["teamid:TEAMAAAAAA", "apple:"]) == ["TEAMAAAAAA"])
    #expect(with(["apple-tool:", "apple:"]) == [], "what `security` writes names no team")
    #expect(with(["teamid:TEAMBBBBBB"]) == ["TEAMBBBBBB"])
    #expect(with([]) == [])
    #expect(with(nil) == nil, "a list that cannot be read is nothing, not an empty one")
  }

  /// R2-5: no keychain to pin to means nothing is read, made or trusted, and never the search list.
  @Test func noKeychainFailsClosedAndTouchesNothing() {
    let service = "com.talos.test.launch-seal.\(UUID().uuidString.lowercased())"
    let t = KeychainLaunchTrust(service: service, keychain: nil, signer: "sig1", team: "TEAMAAAAAA")
    #expect(t.mac("m", createKey: true) == nil)
    #expect(!t.verify("m", mac: String(repeating: "a", count: 64)))
    #expect(t.keyState() == .unusable && t.macSlot == nil && t.aclTeams() == nil && !t.deleteKey())
    #expect(t.keychainPath == nil)
    let probe: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail]
    #expect(SecItemCopyMatching(probe as CFDictionary, nil) == errSecItemNotFound, "nothing was made in the search list")
  }
}
