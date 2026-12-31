import CryptoKit
import Foundation

/// The widget on the Home Screen (packages/protocol/src/widgets.ts): what it reads and keeps, with no view and no
/// Keychain, so it is tested on any Mac.
public enum HomeList {
    /// What this phone keeps for one paired Mac: how the agent was, and when this phone heard it. A copy kept by an app that still had the
    /// lists opens too.
    public struct Kept: Codable, Equatable, Sendable {
        public let day: HomeDay?
        public let heardAt: Date?

        public init(day: HomeDay? = nil, heardAt: Date? = nil) {
            self.day = day
            self.heardAt = heardAt
        }
    }

    /// The answer's word on the agent; nil from a server that does not say, and for anything else (an error page, a captive portal).
    public static func day(from data: Data) -> HomeDay? {
        struct Answer: Decodable { let glance: HomeDay }
        return (try? JSONDecoder().decode(Answer.self, from: data))?.glance
    }

    /// A time as the server writes it.
    public static func date(_ stamp: String) -> Date? {
        (try? Date(stamp, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(stamp, strategy: .iso8601))
    }

    // MARK: the narrow key

    /// This phone's key for one paired Mac's server, as the Keychain holds it.
    public struct Key: Codable, Equatable, Sendable {
        public let id: String
        public let secret: String

        /// nil unless both have the server's shape.
        public init?(id: String, secret: String) {
            let tail = secret.dropFirst("talos_widget_".count)
            guard Self.isId(id, prefix: "wk_"), secret.hasPrefix("talos_widget_"), tail.utf8.count == 43,
                  tail.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 })
            else { return nil }
            self.id = id
            self.secret = secret
        }

        public static func isId(_ id: String, prefix: String) -> Bool {
            id.hasPrefix(prefix) && id.utf8.count == prefix.utf8.count + 26
                && id.utf8.dropFirst(prefix.utf8.count).allSatisfy { (48...57).contains($0) || (65...90).contains($0) }
        }

        /// What is kept on disk is sealed with a key made from the secret, so it cannot be read once the secret is deleted from the
        /// Keychain (the Mac was removed, or a sign-out), whether or not iOS lets the widget run to delete the file.
        private var sealKey: SymmetricKey {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(secret.utf8)), info: Data("talos-home-list/1".utf8), outputByteCount: 32)
        }

        public func seal(_ kept: Kept) -> Data? {
            guard let plain = try? JSONEncoder().encode(kept) else { return nil }
            return try? AES.GCM.seal(plain, using: sealKey).combined
        }

        public func open(_ sealed: Data) -> Kept? {
            guard let box = try? AES.GCM.SealedBox(combined: sealed), let plain = try? AES.GCM.open(box, using: sealKey) else { return nil }
            return try? JSONDecoder().decode(Kept.self, from: plain)
        }
    }
}
