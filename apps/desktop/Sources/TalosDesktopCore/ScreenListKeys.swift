import CryptoKit
import Foundation
import Security

/// What the allowed list keeps where other programs of the owner's cannot write (review R1-3): the key that seals the file, the
/// file's generation, and the removal memory (the approvals the owner removed or replaced). One record per list.
public struct ScreenListState: Sendable {
  public var key: SymmetricKey
  public var generation: UInt64
  /// SHA-256 (hex) of each removed or replaced approval's signed bytes, newest last.
  public var removed: [String]
  /// Set by a store that kept this record beside another signer's (`SignerScopedItem`): the record was made for this build because the
  /// earlier signer's could not be read. Not saved; a file sealed before this record existed is then a signer change, not tampering.
  public var scopedToSigner: Bool
  /// Wall-clock ms when this list was started (a new key). Every tap signed before it is refused, on every read and every add, so no
  /// older tap passes once the list is new. 0: an older record that kept none.
  public var since: Double
  /// The owner switched "Let my agent use any app" off: kept here, so only Talos can switch it on again. false: never switched off
  /// (or switched on since), and desktop.json says how it is.
  public var anyAppOff = false
  public init(key: SymmetricKey, generation: UInt64, removed: [String] = [], scopedToSigner: Bool = false, since: Double = 0) {
    self.key = key
    self.generation = generation
    self.removed = removed
    self.scopedToSigner = scopedToSigner
    self.since = since
  }
}

public struct ScreenListKeyError: Error, Equatable, Sendable {
  public enum Kind: Equatable, Sendable {
    case other
    /// The record exists but this build may not read it (the Keychain answered auth failed or no access for the item, or no prompt
    /// allowed while the keychain is unlocked).
    case notReadableByThisBuild
  }
  public var why: String
  public var kind: Kind
  public init(_ why: String, kind: Kind = .other) {
    self.why = why
    self.kind = kind
  }
}

/// The record's store. The app's is the Keychain (`KeychainListKeyStore`); tests use one in memory and never touch the Keychain.
public protocol ScreenListKeyStore: Sendable {
  /// The list's record, made (a new key, generation 0, nothing removed) when there is none yet.
  func load(account: String) -> Result<ScreenListState, ScreenListKeyError>
  func save(_ state: ScreenListState, account: String) -> Result<Void, ScreenListKeyError>
  /// A new record this build can read, made beside one it cannot (which is never touched), after `load` said `notReadableByThisBuild`.
  func makeOwnRecord(account: String) -> Result<ScreenListState, ScreenListKeyError>
}

extension ScreenListKeyStore {
  public func makeOwnRecord(account: String) -> Result<ScreenListState, ScreenListKeyError> {
    .failure(ScreenListKeyError("this build cannot make a record of its own"))
  }
}

/// The record as one generic password, kept the way the launch seal keeps its key (`KeychainItem`: this device only, never synced,
/// no prompt ever; a call the Keychain would ask about fails, and the list then allows nothing). A record that exists but cannot be
/// read is never replaced: a build signed by another signer keeps its own record beside it (`SignerScopedItem`), starting empty, so
/// the owner allows the apps again once instead of the list allowing nothing for good.
public struct KeychainListKeyStore: ScreenListKeyStore, @unchecked Sendable {
  public static let service = "com.talos.app.screen-allowed-apps"
  let service: String
  let keychain: SecKeychain?
  let signer: String?
  let reader: (KeychainItem) -> (Data?, OSStatus)
  let locked: () -> Bool
  /// `keychain` limits every call to that one keychain (a test's throwaway one); nil is the owner's Keychain, as the app uses.
  /// `reader` and `locked` are seams for a test that must drive the Keychain's answers without the real one.
  public init(
    service: String = KeychainListKeyStore.service, keychain: SecKeychain? = nil, signer: String? = SignerKey.current(),
    reader: @escaping (KeychainItem) -> (Data?, OSStatus) = { $0.read() }, locked: (() -> Bool)? = nil
  ) {
    self.service = service
    self.keychain = keychain
    self.signer = signer
    self.reader = reader
    self.locked = locked ?? { KeychainAccess.isLocked(keychain) }
  }

  func scopedItem(account: String) -> SignerScopedItem {
    SignerScopedItem(service: service, account: account, keychain: keychain, signer: signer, reader: reader, locked: locked)
  }

  public func load(account: String) -> Result<ScreenListState, ScreenListKeyError> {
    let (item, d, st) = scopedItem(account: account).resolve()
    let scoped = item.account != account
    if st == errSecSuccess {
      guard let d, var s = Self.decode(d) else { return .failure(ScreenListKeyError("the Keychain record is not one Talos made")) }
      s.scopedToSigner = scoped
      return .success(s)
    }
    guard st == errSecItemNotFound else { return .failure(ScreenListKeyError(Self.text(st), kind: Self.kind(st, locked: locked))) }
    let made = ScreenListState(key: SymmetricKey(size: .bits256), generation: 0, scopedToSigner: scoped)
    let a = item.add(Self.encode(made))
    guard a == errSecSuccess else { return .failure(ScreenListKeyError(Self.text(a))) }
    return .success(made)
  }

  /// Only the item named for this signer is ever made; the plain item (another signer's) is neither read for change nor overwritten.
  public func makeOwnRecord(account: String) -> Result<ScreenListState, ScreenListKeyError> {
    guard let signer else { return .failure(ScreenListKeyError("this build has no signer to keep a record of its own under")) }
    let own = KeychainItem(service: service, account: account + ".signer-" + signer, keychain: keychain)
    let made = ScreenListState(key: SymmetricKey(size: .bits256), generation: 0, scopedToSigner: true)
    let a = own.add(Self.encode(made))
    guard a == errSecSuccess else { return .failure(ScreenListKeyError(Self.text(a), kind: Self.kind(a, locked: locked))) }
    return .success(made)
  }

  /// The Keychain's answers that mean "this item exists, and not for this build to read" (`KeychainAccess.denied`). A cancelled
  /// prompt or a duplicate item is not that, and neither is a locked keychain.
  static func kind(_ st: OSStatus, locked: () -> Bool) -> ScreenListKeyError.Kind {
    KeychainAccess.denied(st, locked: locked) ? .notReadableByThisBuild : .other
  }

  public func save(_ state: ScreenListState, account: String) -> Result<Void, ScreenListKeyError> {
    let st = scopedItem(account: account).resolve().item.update(Self.encode(state))
    return st == errSecSuccess ? .success(()) : .failure(ScreenListKeyError(Self.text(st)))
  }

  static func encode(_ s: ScreenListState) -> Data {
    var o: [String: Any] = [
      "v": 1, "key": s.key.withUnsafeBytes { Data($0) }.base64EncodedString(), "generation": NSNumber(value: s.generation),
      "removed": s.removed, "since": s.since,
    ]
    if s.anyAppOff { o["any_app_off"] = true }
    return (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])) ?? Data()
  }

  static func decode(_ d: Data) -> ScreenListState? {
    guard let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], JSONValue.int(o["v"]) == 1,
      let k = (o["key"] as? String).flatMap({ Data(base64Encoded: $0) }), k.count == 32, let g = JSONValue.int(o["generation"]), g >= 0
    else { return nil }
    let removed = ((o["removed"] as? [Any]) ?? []).compactMap { $0 as? String }
    let since = (o["since"] as? NSNumber)?.doubleValue ?? 0
    var s = ScreenListState(key: SymmetricKey(data: k), generation: UInt64(g), removed: removed, since: since.isFinite && since > 0 ? since : 0)
    s.anyAppOff = JSONValue.bool(o["any_app_off"]) ?? false
    return s
  }

  static func text(_ st: OSStatus) -> String {
    (SecCopyErrorMessageString(st, nil) as String?) ?? "Keychain error \(st)"
  }
}
