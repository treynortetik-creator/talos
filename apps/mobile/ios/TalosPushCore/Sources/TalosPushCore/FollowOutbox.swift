import Foundation

/// What the app itself tells the server about a Lock Screen box when no page is awake (#1713, docs/IOS-PUSH.md "The box's token without a
/// page"). Pure rules and no network: the app part (`FollowBoxPoster`) stores this value for this device only and sends what `next` says.
///
/// A box started by a server that knows the ticket plan carries a ticket (`TalosFollowAttributes.ticket`). With it the app posts the box's
/// token to `POST /api/push/activity/box` of the pairing its mark names. The server's side, which this keeps to:
///   - the body has exactly `v: 1, mark, ticket, env` and one of `activity_token`, `ended_token`; anything else is refused with 401;
///   - 204 is done; 401 is final for this ticket (no retry); 429, 408, 5xx and no connection are kept and tried again at the next wake or
///     opening of the app;
///   - the box's token goes first, "ended" after it, never the other way round;
///   - at most 5 token changes per ticket; the same token again is not a change, so what was sent is remembered.
/// A box with no ticket (an older server) is not tracked here: the page sends, as before. Ticket and token are never logged.
public struct FollowOutbox: Codable, Equatable {
    public static let maxChanges = 5

    public struct Box: Codable, Equatable {
        public var mark: String
        public var ticket: String
        public var env: String
        /// The token the server last accepted for this box, so the same one is not sent twice.
        public var sentToken: String?
        /// How many different tokens the server accepted for this ticket.
        public var changes: Int = 0
        /// The latest token not yet accepted.
        public var waitingToken: String?
        /// The token of this box, given when it ended and not yet accepted.
        public var endedToken: String?
        public var ended: Bool = false
        /// The server said 401 to this ticket: nothing more is sent with it.
        public var dead: Bool = false
    }

    /// Keyed by the box's own id (ActivityKit's `Activity.id`).
    public var boxes: [String: Box] = [:]
    /// For the trial line under the switch: when the app was last woken for a box, and whether its token got through then.
    public var lastWake: Date?
    /// The box `lastWake` is about; `lastThrough` follows only that box's own token, never another box's, never an ended note.
    public var lastWakeBox: String?
    public var lastThrough: Bool?
    /// When the server took that box's token (204). The line shows this beside the wake time, so a request that only went out when the owner
    /// opened the app cannot pass for one that went out on the locked phone.
    public var lastToldAt: Date?
    /// A wake is provisional until the app has stayed unopened for 10 seconds: iOS can report "background" while the owner is opening the app
    /// (launch comes before the screen is up). `previous` is what the line said before; `settleWake` puts it back when the app turns active
    /// right after. Kept with the rest, so it works when the app was ended in between.
    public var wakeIsProvisional = false
    public var previous: Previous?
    public struct Previous: Codable, Equatable {
        public var wake: Date?
        public var box: String?
        public var through: Bool?
        public var toldAt: Date?
    }
    /// Boxes already met, with or without a ticket, so a box found again at launch or opening is not "woken for" a second time.
    public var seen: Set<String> = []

    public init() {}

    public struct Request: Equatable {
        public enum Kind: Equatable { case activity, ended }
        public let boxId: String
        public let kind: Kind
        public let mark: String
        public let ticket: String
        public let env: String
        public let token: String
    }

    public enum Outcome: Equatable {
        case done
        /// 401 or any answer that says this ticket will never be taken.
        case refused
        /// Kept for the next wake or opening.
        case retry
    }

    /// 204 is done; 400, 401, 404 and 413 are answers that will not change for this ticket; everything else (a timeout, 429, a server error, a
    /// redirect or a page from a sign-in wall, no answer) is kept and tried again later.
    public static func outcome(status: Int?) -> Outcome {
        guard let status else { return .retry }
        if status == 204 { return .done }
        if [400, 401, 404, 413].contains(status) { return .refused }
        return .retry
    }

    // MARK: what the app sees

    /// A box showed up. `woken` is true only when iOS woke the app in the background for it. Only a box not met before, and woken for, counts
    /// for the trial line; a box without a ticket (an older server) is remembered but not tracked here.
    public mutating func boxSeen(id: String, mark: String, ticket: String?, env: String, woken: Bool, now: Date) {
        let fresh = seen.insert(id).inserted
        if fresh, woken {
            // a wake still provisional keeps the older "previous": two quick wakes roll back to what was true before both
            if !wakeIsProvisional { previous = Previous(wake: lastWake, box: lastWakeBox, through: lastThrough, toldAt: lastToldAt) }
            wakeIsProvisional = true
            lastWake = now
            lastWakeBox = id
            lastThrough = nil
            lastToldAt = nil
        }
        guard let ticket, !ticket.isEmpty else { return }
        if boxes[id] == nil { boxes[id] = Box(mark: mark, ticket: ticket, env: env) }
    }

    /// The app became active. A wake counted less than 10 seconds ago was an opening, not a wake: the line goes back to what it said before
    /// (the box is not counted any more, so its token's result no longer touches the line). An older one stands.
    public mutating func settleWake(now: Date) {
        guard wakeIsProvisional else { return }
        wakeIsProvisional = false
        guard let wake = lastWake, now.timeIntervalSince(wake) < 10, let p = previous else { return }
        lastWake = p.wake
        lastWakeBox = p.box
        lastThrough = p.through
        lastToldAt = p.toldAt
        previous = nil
    }

    /// Boxes that are no longer showing and have nothing left to tell are forgotten (they ended while the app was not running).
    public mutating func forget(notIn showing: Set<String>) {
        seen = seen.intersection(showing)
        for (id, b) in boxes where !showing.contains(id) && b.waitingToken == nil && b.endedToken == nil { boxes[id] = nil }
    }

    /// iOS gave the box a token (the first one, or a new one).
    public mutating func token(id: String, hex: String) {
        guard var b = boxes[id], !b.dead else { return }
        if hex == b.sentToken { b.waitingToken = nil } else { b.waitingToken = hex }
        boxes[id] = b
    }

    /// The box ended (swiped away, ended by the server or by the app). Its token is the note; without one there is nothing to tell.
    public mutating func ended(id: String, hex: String?) {
        guard var b = boxes[id] else { return }
        b.ended = true
        if let hex, !b.dead { b.endedToken = hex }
        if b.endedToken == nil { b.waitingToken = nil }
        boxes[id] = b
        prune(id)
    }

    /// Everything of a pairing's boxes goes (its Mac was removed, or the owner signed out of it).
    public mutating func drop(mark: String) {
        boxes = boxes.filter { $0.value.mark != mark }
    }

    /// The switch went Off: every box ends and what waited for it goes, but the trial line's facts stay.
    public mutating func dropBoxes() {
        boxes = [:]
    }

    public mutating func dropAll() {
        boxes = [:]
        seen = []
        lastWake = nil
        lastWakeBox = nil
        lastThrough = nil
        lastToldAt = nil
        wakeIsProvisional = false
        previous = nil
    }

    // MARK: what to send

    /// The next request, or nil. A box's token before its "ended" note, and no token past the fifth change.
    /// `skipping` holds boxes that could not be reached in this pass, so one Mac's unreachable server never holds up another's.
    public func next(skipping: Set<String> = []) -> Request? {
        for id in boxes.keys.sorted() where !skipping.contains(id) {
            guard let b = boxes[id], !b.dead else { continue }
            if let t = b.waitingToken, b.changes < Self.maxChanges {
                return Request(boxId: id, kind: .activity, mark: b.mark, ticket: b.ticket, env: b.env, token: t)
            }
            if b.ended, let t = b.endedToken, b.waitingToken == nil || b.changes >= Self.maxChanges {
                return Request(boxId: id, kind: .ended, mark: b.mark, ticket: b.ticket, env: b.env, token: t)
            }
        }
        return nil
    }

    /// What came of one request.
    public mutating func result(_ r: Request, _ outcome: Outcome, now: Date) {
        guard var b = boxes[r.boxId] else { return }
        // the trial line is about the token of the box the app was woken for: no other box, no ended note
        let counts = r.kind == .activity && r.boxId == lastWakeBox
        switch outcome {
        case .retry:
            if counts { lastThrough = false }
            return
        case .done:
            if counts { lastThrough = true; lastToldAt = now }
            switch r.kind {
            case .activity:
                if b.sentToken != r.token { b.changes += 1 }
                b.sentToken = r.token
                if b.waitingToken == r.token { b.waitingToken = nil }
            case .ended:
                boxes[r.boxId] = nil
                return
            }
        case .refused:
            if counts { lastThrough = false }
            switch r.kind {
            case .activity:
                b.waitingToken = nil
                b.dead = true
            case .ended:
                boxes[r.boxId] = nil
                return
            }
            b.endedToken = nil
        }
        boxes[r.boxId] = b
        prune(r.boxId)
    }

    /// A box that ended and has nothing left to tell is forgotten.
    private mutating func prune(_ id: String) {
        guard let b = boxes[id], b.ended, b.endedToken == nil, b.waitingToken == nil else { return }
        boxes[id] = nil
    }

    /// What the trial line says, in plain words, from a state. Only a new box that iOS woke the app for counts, and only that box's own token.
    /// Both times are clock times (never "just now"), so they can be compared: a request that went out only when the owner opened the app
    /// shows a later time than the wake. No token, ticket or address in it.
    public func trialLine(time: (Date) -> String) -> String {
        guard let wake = lastWake else { return "Talos hasn't noticed a new box by itself yet." }
        let woken = "Talos last noticed a new box by itself at \(time(wake))."
        switch lastThrough {
        case true?:
            if let told = lastToldAt { return "\(woken) Your Talos server last heard how to update it at \(time(told))." }
            return "\(woken) Your Talos server can update it."
        case false?: return "\(woken) Your Talos server couldn't update it so far."
        case nil: return "\(woken) Your Talos server can't update it yet."
        }
    }
}
