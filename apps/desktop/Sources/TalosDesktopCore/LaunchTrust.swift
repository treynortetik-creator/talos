import CryptoKit
import Foundation
import Security

/// A seal on `confirmed_launch` (DESKTOP-SPEC 4.4; docs/desktop.md "The development-channels warning"). `desktop.json` can be written by any
/// program running as the owner, the agent included, so a fingerprint stored there stops accidents, not a determined agent. The seal is an
/// HMAC-SHA256 over the fingerprint (and the per-piece description stored beside it) with a 32-byte key that is created on the owner's first
/// confirm and lives in the Keychain, where an agent writing files cannot read it. `desktop.json` keeps the fingerprint and its MAC; the guard
/// trusts the fingerprint only while the MAC verifies. Fail closed: no key, no MAC, a MAC that does not verify, or a Keychain that cannot be
/// read all read as "this launch is not the confirmed one", which puts the warning on the popup the owner clicks once.
public protocol LaunchTrust: Sendable {
  /// The MAC of `message`. With `createKey` (the owner's own confirm) a missing key is made first; without it a missing key gives nil.
  /// nil also when the key store cannot be used.
  func mac(_ message: String, createKey: Bool) -> String?
  /// Whether `mac` is the MAC of `message` under the stored key. False for a missing or unreadable key, a malformed MAC and a wrong one.
  func verify(_ message: String, mac: String) -> Bool
  /// Where the key stands, asked without making one. Default: readable when a key answers, else unusable.
  func keyState() -> KeyState
  /// The Team ID of the running app's own signature (`SignerKey.currentTeam`); nil when it has none.
  var sealTeam: String? { get }
  /// Where this signer's seal is kept in desktop.json: nil is `confirmed_launch_mac` (the plain item's), else a key of `confirmed_launch_macs`.
  /// Asked after a key is made, since making one can move it.
  var macSlot: String? { get }
  /// The Team IDs the plain (other signer's) key item's partition list names (`teamid:`); nil when it cannot be read.
  func aclTeams() -> Set<String>?
}

extension LaunchTrust {
  public func keyState() -> KeyState { mac("talos-launch-seal/key-state", createKey: false) == nil ? .unusable : .readable }
  public var sealTeam: String? { nil }
  public var macSlot: String? { nil }
  public func aclTeams() -> Set<String>? { nil }
}

public enum LaunchSeal {
  /// The owner's confirm of `fingerprint`: stores it with its parts and the MAC (making the key on the first one). False when no MAC could be
  /// made (the Keychain cannot be used): the fingerprint is stored anyway, unsealed, so the guard does not trust it and the next start asks again.
  /// The MAC goes in this signer's slot (`LaunchTrust.macSlot`); another signer's slot is kept while the launch is the same one, so a
  /// return to that signer finds its seal, and dropped when the launch itself changes (it seals a launch no one asks about any more).
  @discardableResult
  public static func confirm(_ c: inout DesktopConfig, fingerprint: String, parts: [String: String], trust: LaunchTrust) -> Bool {
    let newParts = parts.isEmpty ? nil : parts
    if c.confirmedLaunch != fingerprint || c.confirmedLaunchParts != newParts {
      c.confirmedLaunchMac = nil
      c.confirmedLaunchMacs = nil
    }
    c.confirmedLaunch = fingerprint
    c.confirmedLaunchParts = newParts
    guard let mac = trust.mac(message(fingerprint: fingerprint, parts: newParts), createKey: true) else {
      c.confirmedLaunchMac = nil
      c.confirmedLaunchMacs = nil
      c.confirmedLaunchSigner = nil
      return false
    }
    if let slot = trust.macSlot {
      var m = c.confirmedLaunchMacs ?? [:]
      m[slot] = mac
      c.confirmedLaunchMacs = m
    } else {
      c.confirmedLaunchMac = mac
    }
    c.confirmedLaunchSigner = trust.sealTeam
    return true
  }

  /// The seals this signer may read, its own slot's first. An earlier version of the app kept a seal made under the own key of a later
  /// signer in `confirmed_launch_mac`, so that one is tried too (against this signer's own key, which is what makes it this signer's).
  static func storedMacs(_ c: DesktopConfig, trust: LaunchTrust) -> [(mac: String, legacy: Bool)] {
    guard let slot = trust.macSlot else { return c.confirmedLaunchMac.map { [($0, false)] } ?? [] }
    return (c.confirmedLaunchMacs?[slot].map { [($0, false)] } ?? []) + (c.confirmedLaunchMac.map { [($0, true)] } ?? [])
  }

  /// A seal in `confirmed_launch_mac` that verifies under this signer's OWN key (a seal an earlier version made there) moves into this
  /// signer's slot, so the plain item's seal and this signer's are never the same field. True when it moved.
  @discardableResult
  public static func adoptLegacySeal(_ c: inout DesktopConfig, trust: LaunchTrust) -> Bool {
    guard let slot = trust.macSlot, let stored = c.confirmedLaunch, let mac = c.confirmedLaunchMac,
      c.confirmedLaunchMacs?[slot] == nil,
      trust.verify(message(fingerprint: stored, parts: c.confirmedLaunchParts), mac: mac)
    else { return false }
    var m = c.confirmedLaunchMacs ?? [:]
    m[slot] = mac
    c.confirmedLaunchMacs = m
    c.confirmedLaunchMac = nil
    return true
  }

  /// Whether `c` holds a confirmed launch equal to `fingerprint`, described by these same `parts`, whose seal verifies. The one place the guard's
  /// "not changed" is decided.
  public static func isConfirmed(_ c: DesktopConfig, fingerprint: String, parts: [String: String], trust: LaunchTrust) -> Bool {
    guard let stored = c.confirmedLaunch, stored == fingerprint, c.confirmedLaunchParts == (parts.isEmpty ? nil : parts) else { return false }
    let m = message(fingerprint: stored, parts: c.confirmedLaunchParts)
    return storedMacs(c, trust: trust).contains { trust.verify(m, mac: $0.mac) }
  }

  /// What the seal was carried over on: the team recorded beside it matched, or none was recorded (an install from before the record).
  public enum SealBasis: String, Equatable, Sendable {
    case recorded
    case unrecorded
  }

  /// Why a seal was not carried over.
  public enum Refusal: String, Equatable, Sendable {
    /// This build has no Team ID (ad hoc, unsigned), or the team recorded beside the seal is another one.
    case team
    /// The other signer's key item's partition list does not name this team (or cannot be read): an item made some other way, not by
    /// the app's earlier build.
    case acl
  }

  public enum SignerChange: Equatable, Sendable {
    /// Nothing to do: the key is readable or missing, or the stored launch is not one of the candidates (a changed launch stays changed).
    case notApplicable
    /// The seal was made again under this signer's own key; the same launch is confirmed.
    case resealed(SealBasis)
    /// The key is another signer's and this build cannot be shown to be the same team's: the owner confirms at the Mac.
    case differentTeam(Refusal)
    /// Everything held, but the new seal could not be made (the Keychain refused the new key). Nothing was changed.
    case failed

    public var didReseal: Bool { if case .resealed = self { return true } else { return false } }
  }

  /// After a re-sign (Apple Development to Developer ID, same team) the key the earlier signer made cannot be read, so the seal cannot be
  /// checked. When, and only when, ALL of these hold, the seal is made again under a new key of this signer:
  ///  - the stored launch is one of `candidates` (this launch's own fingerprint and parts, exactly: any other folder, program, flag or env
  ///    value is a changed launch and stays one), and a seal is stored;
  ///  - the Keychain says the key is another signer's (it exists, this build is denied it, and this signer has none yet: `keyState`),
  ///    looked for in the login keychain by path, never the search list;
  ///  - that key item's own partition list names this build's team (`aclTeams`, `teamid:<ID>`): an item an agent made with `security`
  ///    carries Apple's tool only, and a team cannot be added to it without the keychain's password;
  ///  - this build has a Team ID in its own signature, and the team recorded beside the seal (if any) is the same one.
  /// A seal with no team recorded (made before this field) is carried over once, on the other evidence. The earlier key and its seal
  /// are never read, changed or deleted: the new seal is kept beside it (`confirmedLaunchMacs`). `c` is left untouched unless it was made.
  @discardableResult
  public static func resealAfterSignerChange(
    _ c: inout DesktopConfig, candidates: [(fingerprint: String, parts: [String: String])], trust: LaunchTrust
  ) -> SignerChange {
    guard let stored = c.confirmedLaunch, c.hasLaunchMac,
      let match = candidates.first(where: { $0.fingerprint == stored && c.confirmedLaunchParts == ($0.parts.isEmpty ? nil : $0.parts) }),
      trust.keyState() == .otherSigner
    else { return .notApplicable }
    guard let team = trust.sealTeam, c.confirmedLaunchSigner == nil || c.confirmedLaunchSigner == team else { return .differentTeam(.team) }
    guard let acl = trust.aclTeams(), acl.contains(team) else { return .differentTeam(.acl) }
    let basis: SealBasis = c.confirmedLaunchSigner == nil ? .unrecorded : .recorded
    let before = c
    guard confirm(&c, fingerprint: match.fingerprint, parts: match.parts, trust: trust) else {
      c = before
      return .failed
    }
    return .resealed(basis)
  }

  /// What is sealed: the fingerprint and the sorted per-piece hashes next to it. A change to either breaks the MAC.
  public static func message(fingerprint: String, parts: [String: String]?) -> String {
    let rows = (parts ?? [:]).keys.sorted().map { "\($0)=\(parts?[$0] ?? "")" }
    return (["talos-launch-seal/v1", fingerprint] + rows).joined(separator: "\n")
  }

  /// HMAC-SHA256 as lowercase hex.
  static func hmac(_ message: String, key: SymmetricKey) -> String {
    HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: key).map { String(format: "%02x", $0) }.joined()
  }

  /// Constant-time check of a hex MAC.
  static func valid(_ mac: String, for message: String, key: SymmetricKey) -> Bool {
    guard mac.utf8.count == 64, mac.utf8.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }) else { return false }
    var bytes: [UInt8] = []
    var i = mac.startIndex
    while i < mac.endIndex {
      let j = mac.index(i, offsetBy: 2)
      guard let b = UInt8(mac[i..<j], radix: 16) else { return false }
      bytes.append(b)
      i = j
    }
    return HMAC<SHA256>.isValidAuthenticationCode(Data(bytes), authenticating: Data(message.utf8), using: key)
  }
}

/// The store the default test suite uses: keys in memory, no Keychain. `available: false` plays a Keychain that cannot be read. It plays the
/// Keychain's one-item-per-signer rule too: the first signer to make a key owns the plain item; a signer after it (`playResign`) cannot read
/// that and keeps a key of its own beside it; going back to the first signer reads the plain item again.
public final class MemoryLaunchTrust: LaunchTrust, @unchecked Sendable {
  private let lock = NSLock()
  private var plain: (owner: String, key: SymmetricKey, teams: Set<String>)?
  private var own: [String: SymmetricKey] = [:]
  private var signer = "signer-0"
  private var resigns = 0
  public var available = true
  /// A test that plays a Keychain that refuses to store a new key.
  public var refuseNewKeys = false
  private var teamValue: String?
  /// A test that plays the Team ID of the running app's signature.
  public var team: String? {
    get { lock.withLock { teamValue } }
    set { lock.withLock { teamValue = newValue } }
  }
  public var sealTeam: String? { team }

  public init(key: SymmetricKey? = nil, team: String? = nil) {
    teamValue = team
    if let key { plain = (signer, key, team.map { [$0] } ?? []) }
  }

  /// Which key this signer reads, and whether it is the plain item's.
  private func current() -> (key: SymmetricKey?, state: KeyState) {
    guard available else { return (nil, .unusable) }
    guard let plain else { return (own[signer], own[signer] == nil ? .missing : .readable) }
    if plain.owner == signer { return (plain.key, .readable) }
    if let k = own[signer] { return (k, .readable) }
    return (nil, .otherSigner)
  }

  public func mac(_ message: String, createKey: Bool) -> String? {
    lock.withLock {
      guard available else { return nil }
      let cur = current()
      if cur.key == nil, createKey, !refuseNewKeys {
        let k = SymmetricKey(size: .bits256)
        if plain == nil { plain = (signer, k, teamValue.map { [$0] } ?? []) } else { own[signer] = k }
      }
      return current().key.map { LaunchSeal.hmac(message, key: $0) }
    }
  }

  public func verify(_ message: String, mac: String) -> Bool {
    lock.withLock {
      guard let key = current().key else { return false }
      return LaunchSeal.valid(mac, for: message, key: key)
    }
  }

  public func keyState() -> KeyState { lock.withLock { current().state } }

  public var macSlot: String? {
    lock.withLock {
      guard let plain, plain.owner != signer else { return nil }
      return signer
    }
  }

  /// What the plain item's access list names (the teams of the programs it trusts): the creating signer's team, as the Keychain records it.
  /// A test that plays an item made some other way sets it (`[]`: Apple's `security` tool, no team of ours).
  public func aclTeams() -> Set<String>? { lock.withLock { plain?.teams } }
  public func setPlainACLTeams(_ t: Set<String>) { lock.withLock { if let p = plain { plain = (p.owner, p.key, t) } } }

  /// A test that plays "the key is gone" (a new Mac, a deleted item).
  public func dropKey() { lock.withLock { plain = nil; own = [:] } }
  public var hasKey: Bool { lock.withLock { current().key != nil } }

  /// A test that plays a re-sign: another signer (a new one each call, or the named one, to go back) with this Team ID.
  public func playResign(team newTeam: String?, signer named: String? = nil) {
    lock.withLock {
      if let named { signer = named } else {
        resigns += 1
        signer = "signer-\(resigns)"
      }
      teamValue = newTeam
    }
  }

  /// The signer the next `playResign(signer:)` goes back to.
  public var currentSigner: String { lock.withLock { signer } }
}

/// The key in the Keychain: one generic password (`kSecClassGenericPassword`) under a Talos service name, this device only, never synced,
/// read with no UI. User interaction is switched off around every call, so a read the Keychain would ask about FAILS (and fails closed)
/// instead of putting a prompt on the owner's screen. Only the item named by `service` and `account` is ever touched.
///
/// Whether the item survives an update of the app was checked before this was written (apps/desktop/scripts/keychain-survival-probe.sh): an
/// item made by a build signed with the owner's team is read by the next build signed with it, with no prompt. A build that cannot read the
/// existing item never replaces it. A build signed by another signer (a local build, then the notarized one) keeps its own key in a second
/// item for that signer (`SignerScopedItem`), so its card is answered once, not at every start; the old signer's item is left alone. An
/// ad hoc build has no signer key and makes no second item: every start of it shows the card (fail closed; the cost is a tap, not a hole).
public final class KeychainLaunchTrust: LaunchTrust, @unchecked Sendable {
  public static let service = "com.talos.app.launch-seal"
  public static let account = "confirmed-launch-v1"
  private let scoped: SignerScopedItem
  private var item: KeychainItem { scoped.primary }
  private let lock = NSLock()

  /// `keychain` limits every call to that one keychain (a test's throwaway one). The default is the owner's login keychain, opened by its
  /// path: never the search list, which a program running as the owner can reorder to put a keychain of its own first. With no keychain
  /// (`nil`, which only an unopenable login keychain gives) nothing is read, made or trusted: the store is unusable, never the search list.
  /// `signer` is this build's signer key (`SignerKey.current()`); tests pass their own. `partitions` is the seam under `aclTeams`.
  public init(
    service: String = KeychainLaunchTrust.service, account: String = KeychainLaunchTrust.account,
    keychain: SecKeychain? = LoginKeychain.open(), signer: String? = SignerKey.current(), team: String? = SignerKey.currentTeam(),
    partitions: ((KeychainItem) -> [String]?)? = nil
  ) {
    sealTeam = team
    self.partitions = partitions ?? { $0.partitionList() }
    usable = keychain != nil
    scoped = SignerScopedItem(service: service, account: account, keychain: keychain, signer: signer)
  }
  private let partitions: (KeychainItem) -> [String]?
  private let usable: Bool

  /// The path of the one keychain every call is limited to; nil when there is none (an unusable store).
  public var keychainPath: String? { item.keychainForScope.flatMap(LoginKeychain.pathOf) }

  /// The 32 key bytes, or nil (missing, locked, not ours to read). A key is made only when the item is missing (`errSecItemNotFound`) and
  /// `create` is set; an item that exists but cannot be read is never replaced (this signer's own item is used instead).
  private func loadKey(create: Bool) -> SymmetricKey? {
    guard usable else { return nil }
    return lock.withLock { scoped.key(create: create).map { SymmetricKey(data: $0) } }
  }

  public func mac(_ message: String, createKey: Bool) -> String? {
    loadKey(create: createKey).map { LaunchSeal.hmac(message, key: $0) }
  }

  public func keyState() -> KeyState { usable ? lock.withLock { scoped.state() } : .unusable }

  public var macSlot: String? { usable ? lock.withLock { scoped.macSlot() } : nil }

  /// The Team IDs the plain item's partition list names (`teamid:`). An item an agent made with `security` carries `apple-tool:` and
  /// `apple:` only, and adding a team to it takes the keychain's password. nil when the list cannot be read.
  public func aclTeams() -> Set<String>? {
    guard usable, let list = partitions(item) else { return nil }
    return PartitionList.teams(list)
  }

  public let sealTeam: String?

  public func verify(_ message: String, mac: String) -> Bool {
    guard let key = loadKey(create: false) else { return false }
    return LaunchSeal.valid(mac, for: message, key: key)
  }

  /// Removes this store's own item (a test's throwaway service). True when it is gone.
  @discardableResult
  public func deleteKey() -> Bool {
    guard usable else { return false }
    return lock.withLock {
      let s = item.delete()
      return s == errSecSuccess || s == errSecItemNotFound
    }
  }
}

/// The one-time step that comes with the seal (standing rule 6: a changed default ships with a re-runnable migration and a way back).
/// Version 2 also changed the fingerprint from FNV-1a to SHA-256 over a length-prefixed encoding, so every earlier seal is cleared.
/// Before the seal, `confirmed_launch` was a plain fingerprint. It cannot be told from one an agent wrote, so it is not trusted: the first
/// start after the update puts the warning on a card, the owner's click on the Mac popup seals it. This step removes the unsealed value (so the card says "not
/// confirmed on this Mac yet" rather than "changed") and records that it ran, in `launch_trust`. It does nothing a second time; setting
/// `launch_trust` back to 0 (or deleting the key) in desktop.json runs it again. The way back to the old behaviour: turn "Press Enter for me"
/// (`auto_confirm_restart`) off, and press Enter in the pane (or tap the card) yourself.
public enum LaunchTrustMigration {
  public static let version = 2

  /// Loads desktop.json and runs the step on what it loaded, writing NOTHING. `migrated` is true when the step changed the config:
  /// the caller saves it. The app's one caller is the supervisor, which saves through its own `saveConfig` (the one place the app
  /// writes desktop.json: it refuses while the file is unreadable, and logs a failed write). No config (no file, or one that cannot
  /// be read) is never migrated.
  public static func read(_ path: String) -> (config: DesktopConfig?, migrated: Bool) {
    guard var c = (try? ConfigFile.load(path)) ?? nil else { return (nil, false) }
    let migrated = run(&c)
    return (c, migrated)
  }

  /// `read`, then the save when the step ran (only a file that exists and loaded is rewritten). The app does not use this (see
  /// `read`); it is for tools and tests. A failed write is returned in `saveError`, never swallowed.
  public static func load(_ path: String) -> (config: DesktopConfig?, migrated: Bool, saveError: Error?) {
    let r = read(path)
    guard r.migrated, let c = r.config else { return (r.config, r.migrated, nil) }
    do { try ConfigFile.save(c, to: path) } catch { return (c, true, error) }
    return (c, true, nil)
  }

  /// True when it changed the config.
  @discardableResult
  public static func run(_ c: inout DesktopConfig) -> Bool {
    guard (c.launchTrust ?? 0) < version else { return false }
    c.launchTrust = version
    // an earlier value is either unsealed or sealed over the old fingerprint: neither is the current format, so the owner clicks once
    c.confirmedLaunch = nil
    c.confirmedLaunchParts = nil
    c.confirmedLaunchMac = nil
    return true
  }
}
