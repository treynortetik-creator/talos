import Foundation

/// The request the app makes for a Lock Screen box's token (`FollowOutbox`): where it goes and exactly what it says.
public enum FollowBoxPost {
    /// `https://<the pairing's own address>/api/push/activity/box`. The address comes only from the stored profile of the mark, never from
    /// a push, and only https; a path, query or fragment the stored address might carry is dropped.
    public static func url(origin: URL) -> URL? {
        guard origin.scheme == "https", origin.host != nil, var c = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        c.user = nil; c.password = nil
        c.path = "/api/push/activity/box"; c.query = nil; c.fragment = nil
        return c.url
    }

    /// Exactly `v: 1, mark, ticket, env` and one token (the server refuses any other field).
    public static func body(_ r: FollowOutbox.Request) -> Data? {
        var o: [String: Any] = ["v": 1, "mark": r.mark, "ticket": r.ticket, "env": r.env]
        o[r.kind == .activity ? "activity_token" : "ended_token"] = r.token
        return try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])
    }
}
