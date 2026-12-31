import CryptoKit
import Foundation

/// Which paired Mac a notification is from.
extension PushCore {
    /// Where the notification extension leaves the key id of the pairing whose key opened the seal. The phone minted that id and no relay
    /// or page is ever told it, so a push that skipped the extension cannot claim to have opened a seal.
    static let fromKey = "talos_from"
    /// A separate, opaque address for fixed phrases. The phone gives it to just this pairing at registration.
    /// A fresh scan has a fresh random key id. Neither the id nor the extension's private mark leaves the phone.
    private static let routeKey = "talos_route"

    public static func routeMark(forKeyId keyId: String) -> String {
        Base64URL.encode(Data(SHA256.hash(data: Data("talos-push-route-v1\n\(keyId)".utf8)).prefix(16)))
    }

    /// The pairings on this phone, by the key ids it minted.
    public struct Pairings: Equatable, Sendable {
        public let keyIds: [String]
        /// A Mac was taken off this phone before: it may still send here, so the only one left is no proof.
        public let removedOne: Bool

        public init(keyIds: [String], removedOne: Bool = false) {
            self.keyIds = keyIds
            self.removedOne = removedOne
        }
    }

    /// A seal takes precedence, then the route. With neither (a server that knows no route yet) it is the only pairing, when no
    /// other was ever removed: removing a Mac here does not withdraw this phone's registration there.
    public static func source(userInfo: [AnyHashable: Any], paired: Pairings) -> String? {
        if let mark = userInfo[fromKey] {
            guard let keyId = mark as? String, paired.keyIds.contains(keyId) else { return nil }
            return keyId
        }
        guard let mark = userInfo[routeKey] else {
            return paired.keyIds.count == 1 && !paired.removedOne ? paired.keyIds[0] : nil
        }
        guard let route = mark as? String, route.utf8.count == 22 else { return nil }
        return paired.keyIds.first { routeMark(forKeyId: $0) == route }
    }

    /// A route alone can never extend Approve to a second pairing.
    public static func allowsApprovalHandoff(userInfo: [AnyHashable: Any], paired: Pairings?) -> Bool {
        guard let paired, source(userInfo: userInfo, paired: paired) != nil else { return false }
        return userInfo[fromKey] != nil || paired.keyIds.count == 1
    }

    /// Only an older, unmarked notification can continue through a choice, and only by an opaque
    /// reference the chosen Mac must resolve. Never forward a shared address such as /t/general.
    public static func pathAfterChoice(_ userInfo: [AnyHashable: Any]) -> String? {
        guard userInfo[fromKey] == nil, userInfo[routeKey] == nil, let path = navigatePath(userInfo) else { return nil }
        if ApproveHandoff.cardId(path: path) != nil { return path }
        guard path.hasPrefix("/open/"), tagNamesOneRelay("thread:" + String(path.dropFirst("/open/".count))) else { return nil }
        return path
    }

    /// Whether a notification is from the pairing `page` is on. `paired` is nil when the list could not be read, which is a no. A nil
    /// `page` is a development build's compiled-in address: a yes only while nothing is paired.
    public static func isFrom(page: String?, userInfo: [AnyHashable: Any], paired: Pairings?) -> Bool {
        guard let paired else { return false }
        guard let page else {
            return paired.keyIds.isEmpty && userInfo[fromKey] == nil && userInfo[routeKey] == nil
        }
        return source(userInfo: userInfo, paired: paired) == page
    }

    /// True for a tag that only one relay can have made, because it holds a random id: `thread:r_<16 characters>` or `card:c_<ULID>`.
    /// `thread:general`, `thread:inbox` and every other fixed tag are the same on every relay.
    public static func tagNamesOneRelay(_ tag: String) -> Bool {
        if tag.hasPrefix("thread:r_") {
            let ref = tag.dropFirst("thread:r_".count)
            return ref.count == 16 && ref.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
        }
        guard tag.hasPrefix("card:") else { return false }
        return ApproveHandoff.cardId(path: "/card/" + String(tag.dropFirst("card:".count))) != nil
    }

    /// Whether the page may silence or clear a notification it named by `tag`: it is from that page's pairing, or nobody can say where it
    /// is from and the tag is one only that page's relay can have made.
    public static func concerns(
        page: String?, tag: String, userInfo: [AnyHashable: Any], paired: Pairings?
    ) -> Bool {
        if isFrom(page: page, userInfo: userInfo, paired: paired) { return true }
        return paired != nil && page != nil && userInfo[fromKey] == nil && userInfo[routeKey] == nil && tagNamesOneRelay(tag)
    }

    /// True when the extension marked the notification as another pairing's than `keyId`: signing out of one Mac leaves its words alone.
    public static func isMarkedForAnother(than keyId: String, userInfo: [AnyHashable: Any]) -> Bool {
        guard let mark = userInfo[fromKey] as? String else { return false }
        return mark != keyId
    }
}
