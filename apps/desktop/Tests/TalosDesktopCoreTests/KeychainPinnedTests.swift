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

  @Test func theLoginKeychainIsOpenedByPathNotTheSearchList() throws {
    #expect(LoginKeychain.path(home: "/home/alex") == "/home/alex/Library/Keychains/login.keychain-db")
    let k = try ThrowawayKeychain.make("pathcheck")
    defer { k.remove() }
    let opened = try #require(LoginKeychain.open(path: k.path))
    let real = { (p: String?) in p.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path } }
    #expect(real(LoginKeychain.pathOf(opened)) == real(k.path), "\(String(describing: LoginKeychain.pathOf(opened))) vs \(k.path)")
    // a path with no keychain gives a keychain that holds nothing, never the search list
    let absent = try #require(LoginKeychain.open(path: k.path + ".absent"))
    #expect(KeychainItem(service: "x.absent", account: "a", keychain: absent).read().1 != errSecSuccess)
  }

  /// Every item this signer's lookups touch is limited to the pinned keychain: none is left to the search list.
  @Test func everyLookupIsLimitedToThePinnedKeychain() throws {
    let k = try ThrowawayKeychain.make("pinned")
    defer { k.remove() }
    var scopes: [SecKeychain?] = []
    let s = SignerScopedItem(
      service: "svc", account: "acct", keychain: k.keychain, signer: "sig1",
      reader: { item in
        scopes.append(item.keychainForScope)
        return item.account == "acct" ? (nil, errSecAuthFailed) : (nil, errSecItemNotFound)
      }, locked: { false })
    #expect(s.state() == .otherSigner)
    _ = s.macSlot()
    _ = s.resolve()
    #expect(scopes.count >= 4)
    #expect(scopes.allSatisfy { $0 != nil && CFEqual($0!, k.keychain) })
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

  /// The real read of an item's access list (a throwaway keychain, no secret read): an item made by a program with no partition entry
  /// has none, and a list that cannot be read at all (no item) is nil.
  @Test func anItemWithNoPartitionEntryHasNoTeam() throws {
    let k = try ThrowawayKeychain.make("acl-real")
    defer { k.remove() }
    let service = "com.talos.test.launch-seal.\(UUID().uuidString.lowercased())"
    let t = KeychainLaunchTrust(service: service, keychain: k.keychain, signer: "sig1", team: "TEAMAAAAAA")
    #expect(t.aclTeams() == nil, "no item yet")
    #expect(t.mac("m", createKey: true) != nil)
    let list = KeychainItem(service: service, account: KeychainLaunchTrust.account, keychain: k.keychain).partitionList()
    #expect(list != nil && !(list ?? []).contains { $0.hasPrefix("teamid:") }, "\(String(describing: list))")
    #expect(t.aclTeams() == [])
  }

  @Test func thePartitionTextIsReadInEveryForm() throws {
    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Partitions</key><array><string>teamid:TEAMAAAAAA</string><string>apple:</string></array></dict></plist>"
    let bin = try PropertyListSerialization.data(fromPropertyList: ["Partitions": ["teamid:TEAMAAAAAA", "apple:"]], format: .binary, options: 0)
    for text in [xml, bin.base64EncodedString(), bin.map { String(format: "%02x", $0) }.joined(), "junk teamid:TEAMAAAAAA junk"] {
      #expect(PartitionList.teams(PartitionList.parse(text)) == ["TEAMAAAAAA"], "\(text.prefix(30))")
    }
    #expect(PartitionList.parse("probe.svc") == [], "a plain description names nothing")
    #expect(PartitionList.parse(nil) == [] && PartitionList.parse("") == [])
    #expect(PartitionList.teams(["teamid:", "teamid", "xteamid:AAAAAAAAAA"]) == [])
  }

  /// R2-4: the production default is the login keychain, by path. (Reverting the default to nil makes this red.)
  @Test func theDefaultIsTheLoginKeychainByPath() {
    let path = KeychainLaunchTrust().keychainPath
    let want = LoginKeychain.path(home: NSHomeDirectory())
    let real = { (p: String?) in p.map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().path } }
    #expect(path != nil && real(path) == real(want), "\(String(describing: path)) vs \(want)")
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

  /// The throwaway keychains of this suite leave the user's search list as it was.
  @Test func theSearchListIsLeftAsItWas() throws {
    let before = ThrowawayKeychain.userListPaths()
    let k = try ThrowawayKeychain.make("list-check")
    #expect(ThrowawayKeychain.userListPaths() == before)
    k.remove()
    #expect(ThrowawayKeychain.userListPaths() == before)
  }
}

@Suite("Launch seal: one seal per signer in desktop.json")
struct LaunchSealSlotsTests {
  @Test func theSlotsRoundTripAndAnOldFileReads() throws {
    var c = DesktopConfig.defaults
    c.confirmedLaunch = "f"
    c.confirmedLaunchMac = String(repeating: "a", count: 64)
    c.confirmedLaunchMacs = ["abcdef0123456789": String(repeating: "b", count: 64)]
    let back = try JSONDecoder().decode(DesktopConfig.self, from: JSONEncoder().encode(c))
    #expect(back.confirmedLaunchMacs == c.confirmedLaunchMacs && back.confirmedLaunchMac == c.confirmedLaunchMac)
    var old = c
    old.confirmedLaunchMacs = nil
    let json = String(decoding: try JSONEncoder().encode(old), as: UTF8.self)
    #expect(!json.contains("confirmed_launch_macs"), "an install with one seal writes the file it always did")
    #expect(try JSONDecoder().decode(DesktopConfig.self, from: Data(json.utf8)).confirmedLaunchMacs == nil)
  }
}
