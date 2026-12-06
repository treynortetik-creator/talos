import CryptoKit
import Foundation
import Security

/// One generic password the app keeps for itself (the launch seal's key, the screen helper's allowed-list record): this device only, never
/// synced, read and written with no UI. User interaction is switched off around every call, so a call the Keychain would ask about FAILS (and
/// the caller fails closed) instead of putting a prompt on the owner's screen. Only the item named by `service` and `account` is touched.
public struct KeychainItem: @unchecked Sendable {
  public let service: String
  public let account: String
  private let keychain: SecKeychain?
  /// The one keychain this item is limited to (nil: the owner's search list), for a sibling item in the same place.
  var keychainForScope: SecKeychain? { keychain }

  public init(service: String, account: String, keychain: SecKeychain? = nil) {
    self.service = service
    self.account = account
    self.keychain = keychain
  }

  private func base() -> [String: Any] {
    var q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account,
      kSecAttrSynchronizable as String: false, kSecUseAuthenticationUI as String: kSecUseAuthenticationUIFail,
    ]
    if let keychain { q[kSecMatchSearchList as String] = [keychain] }
    return q
  }

  /// Runs `body` with Keychain prompts switched off for this process, and puts the setting back when the LAST such call ends. The
  /// setting is process-wide: two calls at once (the launch seal and the screen list, or two tests) each saving and restoring it
  /// would let one turn prompts back on while the other is inside a read, and a read the Keychain asks about then waits on a dialog
  /// instead of failing (seen 2026-11-14: a test hung on it). So the calls are counted, and only the first saves and the last restores.
  private func quietly<T>(_ body: () -> T) -> T {
    KeychainQuiet.enter()
    defer { KeychainQuiet.leave() }
    return body()
  }

  /// The item's data and the status (`errSecItemNotFound` when there is none).
  public func read() -> (Data?, OSStatus) {
    quietly {
      var q = base()
      q[kSecReturnData as String] = true
      q[kSecMatchLimit as String] = kSecMatchLimitOne
      var out: CFTypeRef?
      let s = SecItemCopyMatching(q as CFDictionary, &out)
      return (s == errSecSuccess ? out as? Data : nil, s)
    }
  }

  public func add(_ data: Data) -> OSStatus {
    quietly {
      var add = base()
      if let keychain {
        add[kSecMatchSearchList as String] = nil
        add[kSecUseKeychain as String] = keychain
      }
      add[kSecValueData as String] = data
      add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      return SecItemAdd(add as CFDictionary, nil)
    }
  }

  public func update(_ data: Data) -> OSStatus {
    quietly { SecItemUpdate(base() as CFDictionary, [kSecValueData as String: data] as CFDictionary) }
  }

  public func delete() -> OSStatus { quietly { SecItemDelete(base() as CFDictionary) } }

  /// The partition list of the item's access list (the `ACLAuthorizationPartitionID` entry: strings like `teamid:ABCDE12345`, `apple:`,
  /// `apple-tool:`), read from the item's reference without reading its secret (no permission needed). [] when the item has no such
  /// entry; nil when the item or its list cannot be read. Setting a team in it needs the keychain's password, which a program that
  /// only runs as the owner does not have.
  public func partitionList() -> [String]? {
    quietly {
      var q = base()
      q[kSecReturnRef as String] = true
      q[kSecMatchLimit as String] = kSecMatchLimitOne
      var out: CFTypeRef?
      guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let ref = out,
        CFGetTypeID(ref) == SecKeychainItemGetTypeID()
      else { return nil }
      var access: SecAccess?
      guard SecKeychainItemCopyAccess(ref as! SecKeychainItem, &access) == errSecSuccess, let access else { return nil }
      guard let list = SecAccessCopyMatchingACLList(access, kSecACLAuthorizationPartitionID) as? [SecACL] else { return [] }
      var partitions: [String] = []
      for acl in list {
        var apps: CFArray?
        var desc: CFString?
        var sel = SecKeychainPromptSelector()
        guard SecACLCopyContents(acl, &apps, &desc, &sel) == errSecSuccess else { return nil }
        partitions += PartitionList.parse(desc as String?)
      }
      return partitions
    }
  }
}

/// The text of a partition-list entry, however the Keychain hands it over: the property list itself (`{"Partitions": [...]}`, XML or
/// binary), that list in base64 or hex, or text that only contains the entries. Anything else gives none: nothing is guessed.
public enum PartitionList {
  public static func parse(_ description: String?) -> [String] {
    guard let description, !description.isEmpty else { return [] }
    var candidates: [Data] = [Data(description.utf8)]
    if let b = Data(base64Encoded: description.trimmingCharacters(in: .whitespacesAndNewlines)) { candidates.append(b) }
    if let h = hexData(description) { candidates.append(h) }
    for d in candidates {
      if let o = try? PropertyListSerialization.propertyList(from: d, format: nil) as? [String: Any],
        let p = o["Partitions"] as? [String]
      {
        return p
      }
    }
    // not a list: only entries of the exact form are taken from the text
    let text = candidates.map { String(decoding: $0, as: UTF8.self) }.joined(separator: "\n")
    let rx = try? NSRegularExpression(pattern: "(?:teamid|cdhash|apple-tool|apple):[A-Za-z0-9]*")
    return rx.map { r in
      r.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { Range($0.range, in: text).map { String(text[$0]) } }
    } ?? []
  }

  static func hexData(_ s: String) -> Data? {
    let t = s.filter { !$0.isWhitespace }
    guard t.count % 2 == 0, !t.isEmpty, t.allSatisfy({ $0.isHexDigit }) else { return nil }
    var out = Data()
    var i = t.startIndex
    while i < t.endIndex {
      let j = t.index(i, offsetBy: 2)
      guard let b = UInt8(t[i..<j], radix: 16) else { return nil }
      out.append(b)
      i = j
    }
    return out
  }

  /// The Team IDs the list names (`teamid:<ID>`).
  public static func teams(_ partitions: [String]) -> Set<String> {
    Set(partitions.compactMap { $0.hasPrefix("teamid:") && $0.count > 7 ? String($0.dropFirst(7)) : nil })
  }
}

/// The owner's login keychain, by its path, never the user's search list: a program running as the owner can put a keychain of its own
/// first in that list (`security list-keychains -d user -s`), and a read then answers from it.
public enum LoginKeychain {
  public static func path(home: String) -> String { home + "/Library/Keychains/login.keychain-db" }

  public static func open(home: String = NSHomeDirectory()) -> SecKeychain? { open(path: path(home: home)) }

  /// The keychain at `path`. A path with no file still gives a keychain, and every call on it fails: nothing falls back to the search list.
  public static func open(path: String) -> SecKeychain? {
    var kc: SecKeychain?
    return SecKeychainOpen(path, &kc) == errSecSuccess ? kc : nil
  }

  public static func pathOf(_ keychain: SecKeychain) -> String? {
    var len = UInt32(PATH_MAX)
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX))
    guard SecKeychainGetPath(keychain, &len, &buf) == errSecSuccess else { return nil }
    return String(cString: buf)
  }
}

/// The process-wide count behind `KeychainItem.quietly`.
enum KeychainQuiet {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var depth = 0
  nonisolated(unsafe) private static var prior = true

  static func enter() {
    lock.withLock {
      if depth == 0 {
        var p = DarwinBoolean(true)
        SecKeychainGetUserInteractionAllowed(&p)
        prior = p.boolValue
        SecKeychainSetUserInteractionAllowed(false)
      }
      depth += 1
    }
  }

  static func leave() {
    lock.withLock {
      depth -= 1
      if depth == 0 { SecKeychainSetUserInteractionAllowed(prior) }
    }
  }

  /// For tests: whether prompts are off now.
  static var promptsOff: Bool {
    var p = DarwinBoolean(true)
    SecKeychainGetUserInteractionAllowed(&p)
    return !p.boolValue
  }
}

/// Which Keychain answers mean "the item is there and this build may not read it".
public enum KeychainAccess {
  /// Auth failed or no access for the item always; "interaction not allowed" only while the keychain is unlocked. The Keychain gives the same
  /// answer for a locked keychain, which is not another signer's item, so the two are told apart by the keychain's own lock state.
  /// A cancelled prompt and a duplicate item are never this.
  static func denied(_ st: OSStatus, locked: () -> Bool) -> Bool {
    switch st {
    case errSecAuthFailed, errSecNoAccessForItem: return true
    case errSecInteractionNotAllowed: return !locked()
    default: return false
    }
  }

  /// Whether the keychain (nil: the default one) is locked; true when it cannot be told, so nothing is taken for a signer change.
  static func isLocked(_ keychain: SecKeychain?) -> Bool {
    var status = SecKeychainStatus()
    guard SecKeychainGetStatus(keychain, &status) == errSecSuccess else { return true }
    return status & SecKeychainStatus(kSecUnlockStateStatus) == 0
  }
}

/// Who signed the running app, as a short stable id: the first 16 hex characters of the SHA-256 of its designated requirement. nil for
/// an ad hoc or unsigned build, whose requirement is its own code hash and changes with every build.
public enum SignerKey {
  public static func current() -> String? {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
    var req: SecRequirement?
    guard SecCodeCopyDesignatedRequirement(staticCode, [], &req) == errSecSuccess, let req else { return nil }
    var text: CFString?
    guard SecRequirementCopyString(req, [], &text) == errSecSuccess, let t = text as String? else { return nil }
    return key(requirement: t)
  }

  /// The Team ID the running app is signed with (the same string for an Apple Development and a Developer ID certificate of one team), read
  /// from its own code signature, never from a constant. nil for an ad hoc or unsigned build, or a signature with no team.
  public static func currentTeam() -> String? {
    var code: SecCode?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
    var info: CFDictionary?
    guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
      let d = info as? [String: Any], let team = d[kSecCodeInfoTeamIdentifier as String] as? String, !team.isEmpty
    else { return nil }
    return team
  }

  /// The id of a designated requirement's text; nil for an ad hoc one (`cdhash H"..."`).
  public static func key(requirement t: String) -> String? {
    if t.contains("cdhash H\"") || t.isEmpty { return nil }
    return SHA256.hash(data: Data(t.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
  }
}

/// Where a signer-scoped key stands (`SignerScopedItem.state`, `LaunchTrust.keyState`).
public enum KeyState: Equatable, Sendable {
  /// A key this build can read.
  case readable
  /// No key stored at all (a first confirm makes one).
  case missing
  /// A key exists that this build may not read, and none of its own: another signer made it.
  case otherSigner
  /// Cannot be told or used: locked or failing Keychain, a key of the wrong size.
  case unusable
}

/// One record kept per signer when it has to be. The Keychain lets an item be read with no prompt only by the signer that made it, so
/// after the app's signer changes (a local build, then the notarized one) the new app cannot read the old item, and must not replace it
/// (it cannot, and it would not know the item is stale). Then the record lives in a second item, `<account>.signer-<SignerKey>`, made by
/// and readable to this signer; the old signer's item is left alone, so going back to that signer still finds it.
/// An item that is simply missing is made under the plain account, as before. An ad hoc build (no signer key) gets no second item: it
/// fails closed, as before.
public struct SignerScopedItem: @unchecked Sendable {
  public let primary: KeychainItem
  public let signer: String?
  let reader: (KeychainItem) -> (Data?, OSStatus)
  let locked: () -> Bool

  /// `reader` and `locked` are seams: a test answers for the Keychain without touching it.
  public init(
    service: String, account: String, keychain: SecKeychain? = nil, signer: String? = SignerKey.current(),
    reader: @escaping (KeychainItem) -> (Data?, OSStatus) = { $0.read() }, locked: (() -> Bool)? = nil
  ) {
    primary = KeychainItem(service: service, account: account, keychain: keychain)
    self.signer = signer
    self.reader = reader
    self.locked = locked ?? { KeychainAccess.isLocked(keychain) }
  }

  /// The item this signer reads and writes, with its data and the status of that read. The plain item when it can be read or is
  /// missing; this signer's own item only when the plain one exists and the Keychain denied this build access to it (and there is a
  /// signer key); every other failure (a transient I/O error, say) is the plain one's, with its status, so a hiccup never makes a
  /// fresh record beside a valid one.
  public func resolve() -> (item: KeychainItem, data: Data?, status: OSStatus) {
    let (d, s) = reader(primary)
    if s == errSecSuccess || s == errSecItemNotFound { return (primary, d, s) }
    guard let signer, KeychainAccess.denied(s, locked: locked) else { return (primary, nil, s) }
    let own = KeychainItem(service: primary.service, account: primary.account + ".signer-" + signer, keychain: primary.keychainForScope)
    let (d2, s2) = reader(own)
    return (own, d2, s2)
  }

  /// Where the key stands for this signer, without making anything. `otherSigner`: the plain item exists and the Keychain denied this build
  /// access to it, and this signer has no item of its own yet (what a re-sign leaves behind).
  public func state() -> KeyState {
    let (item, d, s) = resolve()
    if item.account != primary.account {  // the plain item was denied; this signer's own was asked
      if s == errSecSuccess, let d, d.count == 32 { return .readable }
      return s == errSecItemNotFound ? .otherSigner : .unusable
    }
    if s == errSecSuccess { return (d?.count == 32) ? .readable : .unusable }
    if s == errSecItemNotFound { return .missing }
    // denied with no signer key to keep an item of our own under (an ad hoc build): another signer's item, and nothing can be made here
    return KeychainAccess.denied(s, locked: locked) ? .otherSigner : .unusable
  }

  /// The slot of `desktop.json` this signer's seal lives in: nil for the plain item (`confirmed_launch_mac`), else this signer's id
  /// (`confirmed_launch_macs`) when the plain item is another signer's and this signer keeps its own beside it.
  public func macSlot() -> String? {
    let (item, _, _) = resolve()
    return item.account != primary.account ? signer : nil
  }

  /// The 32 bytes of a key kept here, made (in the item `resolve` names) when it is missing and `create` is set. nil when there is no key
  /// and none may be made, or the Keychain cannot be used.
  public func key(create: Bool) -> Data? {
    let (item, d, s) = resolve()
    if s == errSecSuccess, let d, d.count == 32 { return d }
    guard create, s == errSecItemNotFound else { return nil }
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
    guard item.add(Data(bytes)) == errSecSuccess else { return nil }
    return Data(bytes)
  }
}
