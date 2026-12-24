import Foundation

/// The mark of each pairing's Lock Screen box (#1713; FollowMark in packages/protocol/src/follow.ts). 16 random bytes made here, once per
/// pairing, for this purpose only: never derived from a name, an address, a key or an id. Apple can read it (it is in the box's fixed
/// attributes) and it tells nothing; two phones of one owner have different marks. It is for matching only and grants nothing.
/// A token event or a tap that brings a mark this phone did not make is ignored.
public protocol FollowMarkStore {
    func get(_ key: String) -> String?
    func set(_ key: String, _ value: String)
    func remove(_ key: String)
}

public struct FollowMarks {
    private let store: FollowMarkStore
    private let random: () -> [UInt8]

    public init(store: FollowMarkStore, random: @escaping () -> [UInt8] = { (0..<16).map { _ in UInt8.random(in: 0...255) } }) {
        self.store = store
        self.random = random
    }

    private static let prefix = "talos.follow.mark."
    private static let index = "talos.follow.marks"

    /// This pairing's mark, made the first time it is asked for.
    public func mark(forKeyId keyId: String) -> String {
        if let have = store.get(Self.prefix + keyId), Self.isMark(have) { return have }
        let made = Base64URL.encode(Data(random()))
        store.set(Self.prefix + keyId, made)
        var all = known()
        all[made] = keyId
        store.set(Self.index, Self.encode(all))
        return made
    }

    /// This pairing's mark if one was made, without making one.
    public func peek(forKeyId keyId: String) -> String? {
        store.get(Self.prefix + keyId).flatMap { Self.isMark($0) ? $0 : nil }
    }

    /// Deletes a pairing's mark (sign-out, a removed server): a box or a tap that still carries it is then no one's.
    public func forget(keyId: String) {
        guard let mark = peek(forKeyId: keyId) else { return }
        store.remove(Self.prefix + keyId)
        var all = known()
        all[mark] = nil
        store.set(Self.index, Self.encode(all))
    }

    /// Every pairing that holds a mark.
    public func keyIds() -> [String] { Array(Set(known().values)) }

    /// The pairing a mark belongs to, or nil for a mark this phone never made.
    public func keyId(forMark mark: String?) -> String? {
        guard let mark, Self.isMark(mark) else { return nil }
        return known()[mark]
    }

    private func known() -> [String: String] {
        guard let text = store.get(Self.index), let data = text.data(using: .utf8),
              let map = try? JSONDecoder().decode([String: String].self, from: data) else { return [:] }
        return map
    }

    private static func encode(_ map: [String: String]) -> String {
        (try? JSONEncoder().encode(map)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    }

    public static func isMark(_ s: String) -> Bool {
        s.utf8.count == 22 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 45 || $0 == 95 }
    }
}

public struct UserDefaultsMarkStore: FollowMarkStore {
    public init() {}
    public func get(_ key: String) -> String? { UserDefaults.standard.string(forKey: key) }
    public func set(_ key: String, _ value: String) { UserDefaults.standard.set(value, forKey: key) }
    public func remove(_ key: String) { UserDefaults.standard.removeObject(forKey: key) }
}
