import Foundation
import Security
import TalosPushCore
import WidgetKit

/// The narrow key of the owner's lists on the Home Screen (`HomeList.Key`): one Keychain item per paired Mac, named by the profile's `keyId`
/// (the phone minted it, a server cannot choose it), in the group the app and its extensions share, "after first unlock, this device
/// only". The app writes and deletes it; the widget reads it. Deleting it also closes what the widget keeps on disk, which is sealed
/// with it. Nothing here is logged.
enum HomeListKeys {
    private static let service = "app.talos.widgets"
    /// The owner's list; the widget Talos has a kind of its own.
    static let widgetKind = "TalosHomeList"
    static let todayKind = "TalosHomeToday"

    private static func query(_ keyId: String?) -> [CFString: Any]? {
        guard let group = NativeKeyStore.group() else { return nil }
        var q: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccessGroup: group]
        if let keyId {
            guard NativeKeyStore.isValid(keyId: keyId) else { return nil }
            q[kSecAttrAccount] = keyId
        }
        return q
    }

    static func load(keyId: String) -> HomeList.Key? {
        guard var q = query(keyId) else { return nil }
        q[kSecReturnData] = true
        q[kSecMatchLimit] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(HomeList.Key.self, from: data)
    }

    static func save(_ key: HomeList.Key, keyId: String) -> Bool {
        guard let q = query(keyId), let data = try? JSONEncoder().encode(key) else { return false }
        SecItemDelete(q as CFDictionary)
        var item = q
        item[kSecValueData] = data
        item[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    /// A sign-out, or the Mac was removed: the key goes, and the widgets are drawn again without its lists.
    static func clear(keyId: String) {
        guard let q = query(keyId) else { return }
        SecItemDelete(q as CFDictionary)
        reload()
    }

    /// The sweep at launch: keys of pairings that are no longer on this phone.
    static func clear(exceptKeyIds kept: Set<String>) {
        guard var q = query(nil) else { return }
        q[kSecReturnAttributes] = true
        q[kSecMatchLimit] = kSecMatchLimitAll
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let rows = out as? [[String: Any]] else { return }
        for case let id as String in rows.map({ $0[kSecAttrAccount as String] }) where !kept.contains(id) { clear(keyId: id) }
    }

    static func reload() { WidgetCenter.shared.reloadAllTimelines() }
}
