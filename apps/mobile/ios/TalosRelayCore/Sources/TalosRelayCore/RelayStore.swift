import Foundation
import Security

/// Where the one stored blob lives.
public protocol KeychainBacking {
    func read() throws -> Data?
    func write(_ data: Data) throws
    func delete() throws
}

public final class InMemoryKeychain: KeychainBacking {
    private var data: Data?
    public init() {}
    public func read() throws -> Data? { data }
    public func write(_ data: Data) throws { self.data = data }
    public func delete() throws { data = nil }
}

public struct KeychainError: Error, Equatable { public let status: OSStatus }

/// One generic-password item (service "talos.relays") holding the whole list and the active id. Readable after the first
/// unlock and never leaves this device. Pass `accessGroup` (the shared `<team>.app.talos.shared` group, already in the
/// app's and both extensions' keychain-access-groups) when an extension must read the profile while the phone is locked.
public struct SystemKeychain: KeychainBacking {
    public static let service = "talos.relays"
    private let account = "relay-list"
    private let accessGroup: String?
    public init(accessGroup: String? = nil) { self.accessGroup = accessGroup }

    private var query: [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: account
        ]
        if let accessGroup { q[kSecAttrAccessGroup as String] = accessGroup }
        return q
    }

    public func read() throws -> Data? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let s = SecItemCopyMatching(q as CFDictionary, &out)
        if s == errSecItemNotFound { return nil }
        guard s == errSecSuccess else { throw KeychainError(status: s) }
        return out as? Data
    }

    public func write(_ data: Data) throws {
        let s = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if s == errSecSuccess { return }
        guard s == errSecItemNotFound else { throw KeychainError(status: s) }
        var q = query
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let a = SecItemAdd(q as CFDictionary, nil)
        guard a == errSecSuccess else { throw KeychainError(status: a) }
    }

    public func delete() throws {
        let s = SecItemDelete(query as CFDictionary)
        guard s == errSecSuccess || s == errSecItemNotFound else { throw KeychainError(status: s) }
    }
}

public enum RelayStoreError: Error, Equatable {
    /// Another stored relay has this relay id, and neither the address nor the Mac's key says the two are the same one.
    case idTakenByAnother(label: String)
}

/// The relay list: every relay this phone is paired with, one of them active. A damaged blob throws; it never reads as an empty
/// list.
public final class RelayStore {
    private struct Blob: Codable {
        var relays: [RelayProfile]
        var active: String?
    }

    /// The one switch for several Macs on a phone. While it is false, `add` replaces the whole list, as the builds before the Mac list did.
    /// True now that the app can choose between Macs (`MacSwitcher`).
    public static let keepsOtherMacs = true

    private let backing: KeychainBacking
    private let keepsOthers: Bool
    public init(backing: KeychainBacking, keepsOthers: Bool = RelayStore.keepsOtherMacs) {
        self.backing = backing
        self.keepsOthers = keepsOthers
    }

    private static var encoder: JSONEncoder { let e = JSONEncoder(); e.dateEncodingStrategy = .iso8601; return e }
    private static var decoder: JSONDecoder { let d = JSONDecoder(); d.dateDecodingStrategy = .iso8601; return d }

    private func load() throws -> Blob {
        guard let data = try backing.read() else { return Blob(relays: [], active: nil) }
        return try Self.decoder.decode(Blob.self, from: data)
    }

    private func save(_ b: Blob) throws { try backing.write(try Self.encoder.encode(b)) }

    public func list() throws -> [RelayProfile] { try load().relays }
    public func activeId() throws -> String? { try load().active }
    public func active() throws -> RelayProfile? {
        let b = try load()
        return b.relays.first { $0.id == b.active }
    }

    /// A damaged item is started again, or a phone holding one could never pair. A Keychain that cannot be read throws, so the other
    /// pairings are never written over.
    private func loadForAdd() throws -> Blob {
        do { return try load() } catch is DecodingError { return Blob(relays: [], active: nil) }
    }

    /// The stored pairings `add` would replace: the ones with the same relay id or the same address. A relay id is public and chosen by the
    /// relay, so on its own it proves nothing: the address (the relay answered there) or the Mac's key (it signed for this scan) must
    /// match too. When neither does, this throws, so a relay that claims another's id can never push that Mac off the phone.
    /// While `keepsOthers` is false that is every stored pairing.
    public func replaced(by profile: RelayProfile) throws -> [RelayProfile] {
        let stored = try loadForAdd().relays
        return keepsOthers ? try Self.replaced(by: profile, in: stored) : stored
    }

    private static func replaced(by new: RelayProfile, in relays: [RelayProfile]) throws -> [RelayProfile] {
        let same = relays.filter { $0.id == new.id || $0.originText == new.originText || $0.keyId == new.keyId }
        if let other = same.first(where: { $0.originText != new.originText && $0.bridgeFp != new.bridgeFp }) {
            throw RelayStoreError.idTakenByAnother(label: other.label)
        }
        return same
    }

    /// Adds a new pairing and makes it active: beside the others when `keepsOthers`, else in place of the whole list. Beside the others it
    /// replaces only what `replaced(by:)` names, so ids stay unique in the list. Nothing is written when that throws.
    public func add(_ profile: RelayProfile) throws {
        guard keepsOthers else { return try save(Blob(relays: [profile], active: profile.id)) }
        var b = try loadForAdd()
        let replaced = try Self.replaced(by: profile, in: b.relays)
        let gone = Set(replaced.map(\.keyId))
        b.relays.removeAll { gone.contains($0.keyId) }
        // The same Mac (same key) scanned again keeps the name it has; another Mac at the same address does not; a new one is named once, here, and keeps that name.
        var profile = profile
        // With no other Mac on the phone nothing is stored: a lone Mac reads as before.
        let kept = replaced.first { $0.bridgeFp == profile.bridgeFp }?.name
        if !b.relays.isEmpty || profile.name != nil || kept != nil {
            profile.name = MacNames.unique(kept ?? profile.name ?? MacNames.fallback, among: b.relays)
        }
        b.relays.append(profile)
        b.active = profile.id
        try save(b)
    }

    /// Gives the Mac with this key id a name typed on this phone (cleaned; a number is added when another Mac has it). False, and nothing
    /// changes, when it is not on the phone or nothing is left of the name.
    @discardableResult
    public func rename(keyId: String, to raw: String) throws -> Bool {
        guard let name = MacNames.clean(raw) else { return false }
        var b = try load()
        guard let i = b.relays.firstIndex(where: { $0.keyId == keyId }) else { return false }
        b.relays[i].name = MacNames.unique(name, among: b.relays.filter { $0.keyId != keyId })
        try save(b)
        return true
    }

    /// Changes the profile with this key id (the pairing the phone minted, never the relay's own id) and nothing else: of what `change`
    /// does, only `bridgeFp`, `lastVerifiedAt` and `attestFailed` are kept. Returns false (and changes nothing) when no stored profile has that key id.
    @discardableResult
    public func update(keyId: String, _ change: (inout RelayProfile) -> Void) throws -> Bool {
        var b = try load()
        guard let i = b.relays.firstIndex(where: { $0.keyId == keyId }) else { return false }
        var edited = b.relays[i]
        change(&edited)
        b.relays[i].bridgeFp = edited.bridgeFp
        b.relays[i].lastVerifiedAt = edited.lastVerifiedAt
        b.relays[i].attestFailed = edited.attestFailed
        try save(b)
        return true
    }

    /// Deletes the stored item outright, so a damaged one (which makes every other call throw) can be cleared.
    public func reset() throws { try backing.delete() }

    /// Removing the active relay leaves none active, whatever else is in the list: only the owner's tap or a scan chooses the next one.
    public func remove(id: String) throws {
        var b = try load()
        b.relays.removeAll { $0.id == id }
        if b.active == id { b.active = nil }
        if b.relays.isEmpty { try backing.delete() } else { try save(b) }
    }

    /// Returns false (and changes nothing) when `id` is not in the list.
    @discardableResult
    public func setActive(_ id: String) throws -> Bool {
        var b = try load()
        guard b.relays.contains(where: { $0.id == id }) else { return false }
        b.active = id
        try save(b)
        return true
    }
}
