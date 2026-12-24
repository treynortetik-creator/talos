import Foundation

/// Which paired Mac a notification is from. Foundation only.
extension PushCore {
    /// Where the notification extension leaves the key id of the pairing whose key opened the seal. The phone minted that id and no relay
    /// or page is ever told it, so a push that skipped the extension cannot name a pairing: a made-up value matches none.
    static let fromKey = "talos_from"

    /// The pairings on this phone, by the key ids it minted.
    public struct Pairings: Equatable, Sendable {
        public let keyIds: [String]

        public init(keyIds: [String]) { self.keyIds = keyIds }
    }

    /// The key id of the pairing a delivered notification came from, or nil when that is not known. Marked: the stored pairing it names.
    /// Not marked (a fixed phrase, with no seal this phone opened): the only pairing, when there is exactly one. Several relays use the same names for General and Inbox, so nothing the push itself says can tell them apart.
    public static func source(userInfo: [AnyHashable: Any], paired: Pairings) -> String? {
        if let mark = userInfo[fromKey] {
            guard let keyId = mark as? String, paired.keyIds.contains(keyId) else { return nil }
            return keyId
        }
        guard paired.keyIds.count == 1 else { return nil }
        return paired.keyIds[0]
    }

    /// Whether a notification is from the pairing `page` is on. `paired` is nil when the list could not be read, which is a no. A nil
    /// `page` is a development build's compiled-in address: a yes only while nothing is paired.
    public static func isFrom(page: String?, userInfo: [AnyHashable: Any], paired: Pairings?) -> Bool {
        guard let paired else { return false }
        guard let page else {
            return paired.keyIds.isEmpty && userInfo[fromKey] == nil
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
        return paired != nil && page != nil && userInfo[fromKey] == nil && tagNamesOneRelay(tag)
    }

    /// True when the extension marked the notification as another pairing's than `keyId`: signing out of one Mac leaves its words alone.
    public static func isMarkedForAnother(than keyId: String, userInfo: [AnyHashable: Any]) -> Bool {
        guard let mark = userInfo[fromKey] as? String else { return false }
        return mark != keyId
    }
}
