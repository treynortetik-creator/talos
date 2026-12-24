import Foundation
import Security
import TalosPushCore

/// What the app keeps for the Lock Screen box outside the page, on this device only: the latest push-to-start token (iOS often does not
/// repeat one it already gave, and the server forgets it on Off) and the `FollowOutbox` (each box's ticket and the tokens not yet taken).
/// One Keychain item, "after first unlock, this device only": never in a backup, never on another device. It lives in the Keychain group the
/// app already shares (a ticket is a secret, so not UserDefaults). Read before the first unlock after a restart it says "unreadable", and
/// the caller then does nothing and ends nothing. Nothing here is logged.
enum FollowVault {
    struct Saved: Codable {
        var start: String?
        var outbox = FollowOutbox()
    }

    private static let service = "app.talos.follow"
    private static let account = "state"
    private static let lock = NSLock()

    private enum Read {
        case unreadable
        case empty
        case saved(Saved)
    }

    private static func query() -> [CFString: Any]? {
        guard let group = KeychainTokenStore.group() else { return nil }
        return [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account, kSecAttrAccessGroup: group]
    }

    private static func read() -> Read {
        guard var q = query() else { return .unreadable }
        q[kSecReturnData] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecItemNotFound { return .empty }
        guard status == errSecSuccess, let data = out as? Data else { return .unreadable }
        // a blob this build cannot decode is nobody's: it is replaced, not kept
        return (try? JSONDecoder().decode(Saved.self, from: data)).map(Read.saved) ?? .empty
    }

    private static func write(_ saved: Saved) -> Bool {
        guard let q = query(), let data = try? JSONEncoder().encode(saved) else { return false }
        SecItemDelete(q as CFDictionary)
        var item = q
        item[kSecValueData] = data
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    /// What is kept, or nil when the Keychain cannot be read now (a phone not yet unlocked since a restart).
    static func load() -> Saved? {
        lock.lock(); defer { lock.unlock() }
        switch read() {
        case .unreadable: return nil
        case .empty: return Saved()
        case .saved(let s): return s
        }
    }

    /// Reads, changes and writes under one lock. False when it could not be read or written (nothing changed).
    @discardableResult
    static func update(_ change: (inout Saved) -> Void) -> Bool {
        lock.lock(); defer { lock.unlock() }
        let current: Saved
        switch read() {
        case .unreadable: return false
        case .empty: current = Saved()
        case .saved(let s): current = s
        }
        var next = current
        change(&next)
        return write(next)
    }

    /// Deletes everything (the last Mac was removed).
    static func clear() {
        lock.lock(); defer { lock.unlock() }
        if let q = query() { SecItemDelete(q as CFDictionary) }
    }
}
