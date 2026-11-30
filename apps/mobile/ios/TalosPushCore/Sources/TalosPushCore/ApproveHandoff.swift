import Foundation

/// Approve on a high-risk card's notification (TALOS_CARD) opens the app, and the page then signs and sends the owner's approval
/// with its own device key, with no second tap. The page may only do that for a tap iOS really delivered, so this app makes a
/// one-time token when (and only when) iOS hands `didReceive` the Approve button of a TALOS_CARD notification. The token is
/// 32 random bytes, kept here in memory and never written anywhere, with the card it is for and the hash of the words the
/// notification displayed. The page gets the token with the tap and must spend it here (`claim`) before it signs: a token is
/// good once, for its own card, for two minutes. A link, a typed URL, a message from page content or a plain tap never gets one,
/// so none of them can make the page send; at most they open the card, as before. A token cannot be guessed and does not outlive
/// this process, so a relaunch, a replaced web view or a retried event cannot send twice.
public final class ApproveHandoff {
    /// How long a token waits for the page (the same two minutes as the page's own arm).
    public static let ttl: TimeInterval = 120
    /// The most tokens kept at once; the oldest goes first.
    public static let maxPending = 8

    private struct Pending {
        let nonce: String
        let cardId: String
        let shown: String
        let at: Date
    }

    private var pending: [Pending] = []
    private let lock = NSLock()
    private let now: () -> Date

    public init(now: @escaping () -> Date = Date.init) {
        self.now = now
    }

    /// The number of tokens waiting (tests).
    public var pendingCount: Int {
        lock.lock(); defer { lock.unlock() }
        return pending.count
    }

    /// The card id of a bare `/card/<id>` path, or nil. The same shape the page accepts (CARD_PATH in nativePush.ts).
    public static func cardId(path: String) -> String? {
        let prefix = "/card/"
        guard path.hasPrefix(prefix) else { return nil }
        let id = String(path.dropFirst(prefix.count))
        let crockford = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
        guard id.count == 28, id.hasPrefix("c_"), id.dropFirst(2).allSatisfy({ crockford.contains($0) }) else { return nil }
        return id
    }

    /// A token for this tap, or nil when it is anything but the Approve button of a TALOS_CARD notification on a card path.
    /// `shown` is what the notification on the screen displayed.
    public func mint(actionIdentifier: String, categoryIdentifier: String, path: String, shown: RichPush.Shown) -> String? {
        guard actionIdentifier == PushCore.approveButton.identifier,
              categoryIdentifier == PushCore.cardCategory,
              let cardId = Self.cardId(path: path) else { return nil }
        var gen = SystemRandomNumberGenerator()
        let nonce = Base64URL.encode(Data((0..<32).map { _ in UInt8.random(in: 0...255, using: &gen) }))
        let hash = RichPush.shownHash(shown.body, subtitle: shown.subtitle, title: shown.title)
        lock.lock(); defer { lock.unlock() }
        pending.append(Pending(nonce: nonce, cardId: cardId, shown: hash, at: now()))
        if pending.count > Self.maxPending { pending.removeFirst(pending.count - Self.maxPending) }
        return nonce
    }

    /// Spends a token. Returns the hash of what the notification showed, once, when the token is known, is for `cardId` and is
    /// still fresh. A token named with another card is spent all the same, so a wrong guess cannot be tried again.
    public func claim(nonce: String, cardId: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        guard let i = pending.firstIndex(where: { $0.nonce == nonce }) else { return nil }
        let p = pending.remove(at: i)
        let age = now().timeIntervalSince(p.at)
        // a clock that went back is treated as a lapse, never as more time
        guard p.cardId == cardId, age >= 0, age <= Self.ttl else { return nil }
        return p.shown
    }

    /// Forgets every token (the app moved to another relay).
    public func clear() {
        lock.lock(); defer { lock.unlock() }
        pending.removeAll()
    }
}

extension PushCore {
    /// The category whose Approve opens the app (high-risk cards, and a card the extension could not offer a background Approve).
    public static let cardCategory = "TALOS_CARD"

    /// What the page hears for a tap that opens the app, or nil for none (dismissed, a background button, no usable path).
    /// `approve` is set only for the Approve button of a TALOS_CARD notification (see `ApproveHandoff`).
    public static func tapEvent(
        identifier: String, defaultIdentifier: String, dismissIdentifier: String, category: String,
        userInfo: [AnyHashable: Any], shown: RichPush.Shown, approvals: ApproveHandoff
    ) -> [String: String]? {
        guard let action = actionName(identifier: identifier, defaultIdentifier: defaultIdentifier, dismissIdentifier: dismissIdentifier),
              let path = navigatePath(userInfo) else { return nil }
        var event = ["action": action, "navigate": path]
        if let nonce = approvals.mint(actionIdentifier: identifier, categoryIdentifier: category, path: path, shown: shown) {
            event["approve"] = nonce
        }
        return event
    }
}
