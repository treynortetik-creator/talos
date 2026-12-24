import CryptoKit
import Foundation
import Security
import TalosPushCore
import TalosRelayCore

/// The notification keys, in the Keychain access group the app and the notification extension share (free tier: Keychain
/// sharing needs no paid capability; the group is `$(AppIdentifierPrefix)app.talos.shared`, resolved at build time into
/// Info.plist, so no Team ID is committed). Three items PER PAIRING: the account name ends in the profile's `keyId`, the id the
/// phone minted when it scanned the relay's code, NOT the relay's own id (a relay can claim another relay's id). So two relays never
/// share a key or a grant, and scanning a relay again always starts with new keys (BYOR.md 3.1, "device keys never mix"). Those
/// three are `ThisDeviceOnly` and readable after the first unlock (the extension runs while the phone is locked): the encryption key
/// (the notification extension, the app and the share extension, which lists the same Keychain
/// group in its entitlements, can read it; the relay seals to its public half), the action key (signs Reply and Approve) and the grant the page got the device key to sign.
/// None of those private keys leaves the Keychain except as bytes in this process, and nothing here is ever logged.
///
/// Two more items per pairing approve a card from its notification: the act-device certificate (public, shared group) and the
/// handle of the signing key inside the Secure Enclave (the app's own group, which no extension lists; only with a passcode).
enum NativeKeyStore {
    enum Failure: Error { case noGroup, badKeyId, keychain(OSStatus) }
    private static let service = "app.talos.push"

    static func group(in bundle: Bundle = .main) -> String? {
        let g = bundle.object(forInfoDictionaryKey: "TalosKeychainGroup") as? String
        return (g?.isEmpty == false) ? g : nil
    }

    /// Only the canonical form of a UUID (what `RelayProfile.keyId` produces) names an item.
    static func isValid(keyId: String) -> Bool { UUID(uuidString: keyId)?.uuidString == keyId }

    private static func query(_ account: String, _ group: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account, kSecAttrAccessGroup: group]
    }

    /// The app's own Keychain group, which no extension lists: where the act-device key's blob lives. nil in an extension.
    static func appGroup(in bundle: Bundle = .main) -> String? {
        let g = bundle.object(forInfoDictionaryKey: "TalosAppKeychainGroup") as? String
        return (g?.isEmpty == false) ? g : nil
    }

    private static func readAccount(_ account: String, in explicit: String? = nil) -> Data? {
        guard let group = explicit ?? group() else { return nil }
        var q = query(account, group)
        q[kSecReturnData] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess else { return nil }
        return out as? Data
    }

    private static func writeAccount(_ account: String, _ data: Data) throws {
        guard let group = group() else { throw Failure.noGroup }
        SecItemDelete(query(account, group) as CFDictionary)
        var item = query(account, group)
        item[kSecValueData] = data
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure.keychain(status) }
    }

    /// False when the item could not be deleted (an item that is not there is fine).
    private static func deleteAccount(_ account: String) -> Bool {
        guard let group = group() else { return false }
        let status = SecItemDelete(query(account, group) as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    private static func read(_ kind: String, _ keyId: String) -> Data? {
        isValid(keyId: keyId) ? readAccount(PushCore.keychainAccount(kind, keyId: keyId)) : nil
    }

    private static func write(_ kind: String, _ keyId: String, _ data: Data) throws {
        guard isValid(keyId: keyId) else { throw Failure.badKeyId }
        try writeAccount(PushCore.keychainAccount(kind, keyId: keyId), data)
    }

    static func encKey(keyId: String) -> P256.KeyAgreement.PrivateKey? {
        read("enc", keyId).flatMap { try? P256.KeyAgreement.PrivateKey(rawRepresentation: $0) }
    }

    static func actKey(keyId: String) -> P256.Signing.PrivateKey? {
        read("act", keyId).flatMap { try? P256.Signing.PrivateKey(rawRepresentation: $0) }
    }

    static func grant(keyId: String) -> String? {
        read("grant", keyId).flatMap { String(data: $0, encoding: .utf8) }
    }

    /// Makes the pairing's two key pairs the first time and returns their public halves (uncompressed points, base64url) every time.
    static func ensureKeys(keyId: String) throws -> (encPub: String, actPub: String) {
        let enc = encKey(keyId: keyId) ?? P256.KeyAgreement.PrivateKey()
        let act = actKey(keyId: keyId) ?? P256.Signing.PrivateKey()
        if encKey(keyId: keyId) == nil { try write("enc", keyId, enc.rawRepresentation) }
        if actKey(keyId: keyId) == nil { try write("act", keyId, act.rawRepresentation) }
        return (Base64URL.encode(enc.publicKey.x963Representation), Base64URL.encode(act.publicKey.x963Representation))
    }

    /// Keeps the grant only if it names THIS pairing's keys, so a stale or foreign grant can never make the phone sign for another key.
    static func saveGrant(_ json: String, keyId: String) throws -> Bool {
        let keys = try ensureKeys(keyId: keyId)
        guard RichPush.grantNamesKeys(json, encPub: keys.encPub, actPub: keys.actPub) else { return false }
        try write("grant", keyId, Data(json.utf8))
        return true
    }

    /// Turn off, sign out, a removed relay: that pairing's grant and both private keys are gone, and no other pairing's are touched.
    /// A new Turn on makes new keys. Every item is tried; false when one could not be deleted (it stays listed by `keyIdsWithKeys`,
    /// so the next launch's sweep tries again).
    @discardableResult
    static func clearAll(keyId: String) -> Bool {
        guard isValid(keyId: keyId) else { return false }
        var ok = true
        PushCore.deleteNotificationSecrets(keyId: keyId) { if !deleteAccount($0) { ok = false } }
        if let app = appGroup() {
            let status = SecItemDelete(query(PushCore.keychainAccount("acthi", keyId: keyId), app) as CFDictionary)
            if status != errSecSuccess && status != errSecItemNotFound { ok = false }
        }
        return ok
    }

    // MARK: the act-device key (approve any card from its notification)

    /// This pairing's signing key inside the Secure Enclave, or nil when none was made yet or it cannot be used.
    static func enclaveKey(keyId: String) -> SecureEnclave.P256.Signing.PrivateKey? {
        guard isValid(keyId: keyId), let app = appGroup(),
              let blob = readAccount(PushCore.keychainAccount("acthi", keyId: keyId), in: app) else { return nil }
        return try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob)
    }

    /// The key, made the first time. nil where there is no Secure Enclave: there is no software fallback. The key never leaves
    /// the Enclave; what is stored is its handle, in the app's own group, only on a phone with a passcode, never synced or
    /// restored elsewhere. No biometry flag: the button already needs the unlocked phone.
    static func ensureEnclaveKey(keyId: String) throws -> SecureEnclave.P256.Signing.PrivateKey? {
        guard isValid(keyId: keyId) else { throw Failure.badKeyId }
        guard SecureEnclave.isAvailable else { return nil }
        if let key = enclaveKey(keyId: keyId) { return key }
        guard let app = appGroup() else { throw Failure.noGroup }
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .privateKeyUsage, &error) else { return nil }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        let account = PushCore.keychainAccount("acthi", keyId: keyId)
        SecItemDelete(query(account, app) as CFDictionary)
        var item = query(account, app)
        item[kSecValueData] = key.dataRepresentation
        item[kSecAttrAccessible] = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure.keychain(status) }
        return key
    }

    /// The certificate the device key signed (public bytes only: the notification extension reads it to pick the buttons).
    static func actCert(keyId: String) -> String? {
        read("acert", keyId).flatMap { String(data: $0, encoding: .utf8) }
    }

    /// Keeps the certificate only if it names this pairing's Enclave key and the stored grant's device.
    static func saveActCert(_ json: String, keyId: String) throws -> Bool {
        guard let key = enclaveKey(keyId: keyId), let info = grant(keyId: keyId).flatMap(RichPush.grantInfo),
              RichPush.certNames(json, actPub: Base64URL.encode(key.publicKey.x963Representation), deviceId: info.deviceId)
        else { return false }
        try write("acert", keyId, Data(json.utf8))
        return true
    }

    /// Forgets the certificate the relay refused. One stored since that tap was signed is a different certificate, and stays.
    static func dropActCert(_ refused: String, keyId: String) {
        guard actCert(keyId: keyId) == refused else { return }
        _ = deleteAccount(PushCore.keychainAccount("acert", keyId: keyId))
    }

    /// True when this pairing holds a certificate for the device its grant names.
    static func holdsActCert(keyId: String) -> Bool {
        guard let cert = actCert(keyId: keyId).flatMap(RichPush.actCertInfo),
              let info = grant(keyId: keyId).flatMap(RichPush.grantInfo) else { return false }
        return cert.deviceId == info.deviceId
    }

    // MARK: which pairings hold keys

    /// The key ids that have an item here (read from the account names), so the keys of a relay that is gone can be found.
    /// The act-device key's handle is looked for in the app's own group, so one left on its own is swept too.
    static func keyIdsWithKeys() -> [String] {
        var ids = Set<String>()
        if let group = group() { ids.formUnion(keyIds(in: group, kinds: PushCore.keychainAccounts)) }
        if let app = appGroup() { ids.formUnion(keyIds(in: app, kinds: ["acthi"])) }
        return ids.sorted()
    }

    private static func keyIds(in group: String, kinds: [String]) -> [String] {
        var q = query("", group)
        q.removeValue(forKey: kSecAttrAccount)
        q[kSecReturnAttributes] = true
        q[kSecMatchLimit] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let rows = out as? [[String: Any]] else { return [] }
        return rows.compactMap { row in
            guard let account = row[kSecAttrAccount as String] as? String, let dot = account.firstIndex(of: ".") else { return nil }
            let id = String(account[account.index(after: dot)...])
            return kinds.contains(String(account[..<dot])) && isValid(keyId: id) ? id : nil
        }
    }

    /// Deletes the keys of every pairing that is not in `kept` (a removed or replaced relay). A deletion that fails leaves the
    /// pairing listed, so the next sweep tries again.
    static func removeKeys(exceptKeyIds kept: Set<String>) {
        for id in keyIdsWithKeys() where !kept.contains(id) { clearAll(keyId: id) }
    }

    // MARK: the old single-relay items

    /// Keys made before each relay had its own may be known to a relay the owner has left, so they are never used: they are only
    /// deleted. The cost is one fresh "Show message text" per relay.
    static func hasLegacyKeys() -> Bool { PushCore.keychainAccounts.contains { readAccount($0) != nil } }

    static func clearLegacy() {
        PushCore.deleteLegacyNotificationSecrets { _ = deleteAccount($0) }
    }

    // MARK: what the notification extension and the quick actions read

    /// The relay list, in the same shared group the app saves it to.
    static func relayStore() -> RelayStore? {
        group().map { RelayStore(backing: SystemKeychain(accessGroup: $0)) }
    }

    /// This phone's own name for a pairing (nil with one Mac or when it is not on the phone): what a notification's title says when the
    /// phone put the Mac's name there. Never anything a push brought.
    static func macName(forKeyId keyId: String) -> String? {
        guard let profiles = try? relayStore()?.list() else { return nil }
        return MacNames.shown(forKeyId: keyId, in: profiles)
    }

    /// The key id of the pairing the app is on now (nil when nothing is paired or the list cannot be read).
    static func activeKeyId(store: RelayStore?) -> String? {
        guard let store, let profile = try? store.active() else { return nil }
        return profile.keyId
    }

    /// Every stored pairing's seal key with that pairing's device id (taken from its grant), the active one first. A pairing with no
    /// key or no readable grant is left out, so its pushes stay closed.
    static func sealCandidates(store: RelayStore?) -> [RichPush.SealCandidate] {
        guard let store, let profiles = try? store.list() else { return [] }
        let active = (try? store.activeId()) ?? nil
        return profiles.sorted { ($0.id == active ? 0 : 1) < ($1.id == active ? 0 : 1) }.compactMap { p in
            guard let key = encKey(keyId: p.keyId), let json = grant(keyId: p.keyId), let info = RichPush.grantInfo(json) else { return nil }
            return RichPush.SealCandidate(keyId: p.keyId, key: key, deviceId: info.deviceId)
        }
    }
}
