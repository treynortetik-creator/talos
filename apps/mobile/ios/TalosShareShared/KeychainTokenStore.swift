import Foundation
import Security
import TalosShareCore

/// The share token in the Keychain access group shared by the app and the share extension (free tier: Keychain sharing
/// needs no paid capability). The group string is `$(AppIdentifierPrefix)app.talos.shared`, resolved at build time into
/// each target's Info.plist (`TalosKeychainGroup`) and entitlements, so no Team ID is ever committed.
///
/// One item per pairing, named by the profile's `keyId` (the id the phone minted, which a relay cannot choose), so a token only ever
/// goes to the relay it came from. A nil `keyId` is the page of a development build's compiled-in address. Replaced on
/// every `save`, never in backups (ThisDeviceOnly: the token is bound to this device). The secret is never logged and `load` returns
/// `ShareToken`, which has no accessor for it.
enum KeychainTokenStore {
    enum Failure: Error { case noGroup, badKeyId, keychain(OSStatus) }

    private static let service = "app.talos.share"
    private static let unnamed = "token"

    static func group(in bundle: Bundle = .main) -> String? {
        let g = bundle.object(forInfoDictionaryKey: "TalosKeychainGroup") as? String
        return (g?.isEmpty == false) ? g : nil
    }

    /// nil for a `keyId` that is not the canonical form of a UUID (what `RelayProfile.keyId` gives).
    private static func account(_ keyId: String?) -> String? {
        guard let keyId else { return unnamed }
        return UUID(uuidString: keyId)?.uuidString == keyId ? "\(unnamed).\(keyId)" : nil
    }

    private static func query(_ account: String, _ group: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account, kSecAttrAccessGroup: group]
    }

    static func save(_ data: Data, keyId: String?) throws {
        guard let group = group() else { throw Failure.noGroup }
        guard let account = account(keyId) else { throw Failure.badKeyId }
        try clear(keyId: keyId)
        var item = query(account, group)
        item[kSecValueData] = data
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure.keychain(status) }
    }

    static func clear(keyId: String?) throws {
        guard let group = group() else { throw Failure.noGroup }
        guard let account = account(keyId) else { throw Failure.badKeyId }
        let status = SecItemDelete(query(account, group) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.keychain(status) }
    }

    static func load(keyId: String?) -> ShareToken? { read(keyId).flatMap(StoredShareToken.decode) }

    /// This pairing's token; or, when it has none yet and it is the phone's only pairing, the one older builds kept under no name (the app
    /// moves it to the pairing at its next launch, but the share sheet must work before that).
    static func load(keyId: String?, isOnlyPairing: Bool) -> ShareToken? {
        load(keyId: keyId) ?? (isOnlyPairing && keyId != nil ? load(keyId: nil) : nil)
    }

    private static func read(_ keyId: String?) -> Data? {
        guard let group = group(), let account = account(keyId) else { return nil }
        var q = query(account, group)
        q[kSecReturnData] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    /// Moves the token that names no pairing (older builds kept only that one) to this pairing. A token the pairing already has stays.
    static func adoptUnnamed(keyId: String) {
        guard let data = read(nil) else { return }
        if read(keyId) == nil {
            do { try save(data, keyId: keyId) } catch { return }  // still there for the next launch
        }
        try? clear(keyId: nil)
    }

    /// Deletes the token of every pairing not in `kept` (a removed relay whose token could not be deleted then).
    static func removeTokens(exceptKeyIds kept: Set<String>) {
        guard let group = group() else { return }
        var q = query(unnamed, group)
        q.removeValue(forKey: kSecAttrAccount)
        q[kSecReturnAttributes] = true
        q[kSecMatchLimit] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let rows = out as? [[String: Any]] else { return }
        for row in rows {
            guard let name = row[kSecAttrAccount as String] as? String, name.hasPrefix(unnamed + ".") else { continue }
            let id = String(name.dropFirst(unnamed.count + 1))
            if !kept.contains(id) { SecItemDelete(query(name, group) as CFDictionary) }
        }
    }
}
