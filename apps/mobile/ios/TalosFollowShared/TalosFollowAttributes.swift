import ActivityKit
import Foundation

/// The Lock Screen box (#1713). Compiled into the app and into the widget extension, which must agree on this type: the relay starts the
/// box by this type's name (`TalosFollowAttributes`, FOLLOW_ATTRIBUTES_TYPE in packages/protocol/src/follow.ts) and sends `ContentState`
/// as JSON. Nothing is fixed per box; everything it shows arrives in the content state: for each row an opaque reference, a state code
/// and, only when the owner's setting allows a name, a seal that only this phone can open (`FollowCore`, `NativeKeyStore`).
struct TalosFollowAttributes: ActivityAttributes {
    /// The pairing's opaque mark (FollowMark in packages/protocol/src/follow.ts): random, made by this phone for this purpose, set by the start
    /// push from what the phone registered. Apple can read it and it tells nothing. It only matches a token or a tap to the pairing that
    /// started the box (`FollowMarks`); it grants nothing. Absent on a box that did not carry one: such a box is ignored.
    var mark: String?
    /// A one-time ticket the server put in the start push: with it the app tells the server this box's own token without any page (a locked
    /// phone has none awake). Absent on a box from an older server: then only the page sends it. Never shown, never logged.
    var ticket: String?

    struct ContentState: Codable, Hashable {
        var v: Int
        var rows: [Row]
        var more: Int
    }

    struct Row: Codable, Hashable {
        /// A random reference for the row (the relay's `r_...`), never the thread's id.
        var r: String
        /// working | waits | done | stopped | nonews (anything else reads as No news).
        var s: String
        /// The thread's name, sealed for this phone (the SealEnvelope of push-rich.ts). Absent: the row says "A thread".
        var n: Seal?
    }

    struct Seal: Codable, Hashable {
        var v: Int
        var id: String
        var epk: String
        var iv: String
        var ct: String

        /// The shape `RichPush.open(envelope:...)` reads.
        var envelope: [String: Any] { ["v": v, "id": id, "epk": epk, "iv": iv, "ct": ct] }
    }
}
