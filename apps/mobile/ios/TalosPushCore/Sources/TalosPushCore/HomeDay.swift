import Foundation

/// How the agent is and what comes next (packages/protocol/src/widgets.ts `WidgetGlance`), and what the widgets Talos and Today make of it at
/// a given time. No view and no Keychain, so it is tested on any Mac.
public struct HomeDay: Codable, Equatable, Sendable {
    public struct Run: Codable, Equatable, Sendable {
        public let at: String
        public let name: String
        public var date: Date? { HomeList.date(at) }
    }

    public let state: String
    public let text: String?
    /// The thread, as a notification names it.
    public let ref: String?
    public let offlineSince: String?
    let runList: HomeList.Lossy<Run>
    public var runs: [Run] { runList.values }

    enum CodingKeys: String, CodingKey { case state, text, ref, offlineSince = "offline_since", runList = "runs" }

    public enum Face: Equatable, Sendable {
        /// Something waits for the owner; its title, when it has one.
        case needs(String?)
        case working(String?)
        case quiet
        /// The Mac is away since then.
        case away(Date)
        /// This phone has not reached the server since then, so what it last heard may be over.
        case noNews(Date)
    }

    /// A Mac that reconnects within this time was never away.
    public static let awayAfter: TimeInterval = 10 * 60
    /// "Working" and "Needs you" are not believed for longer than this without a new word.
    public static let believedFor: TimeInterval = 2 * 60 * 60

    public func awaySince(at now: Date) -> Date? {
        offlineSince.flatMap(HomeList.date).flatMap { now.timeIntervalSince($0) >= Self.awayAfter ? $0 : nil }
    }

    public func face(at now: Date, heardAt: Date) -> Face {
        if let since = awaySince(at: now) { return .away(since) }
        guard state == "needs" || state == "working" else { return .quiet }
        if now.timeIntervalSince(heardAt) > Self.believedFor { return .noNews(heardAt) }
        return state == "needs" ? .needs(text) : .working(text)
    }

    /// What still comes today, soonest first.
    public func left(at now: Date, calendar: Calendar = .current) -> [Run] {
        runs.filter { $0.date.map { $0 > now && calendar.isDate($0, inSameDayAs: now) } ?? false }
    }

    /// The times after `now` at which a widget looks different although nothing new was heard.
    public func edges(after now: Date, heardAt: Date, calendar: Calendar = .current) -> [Date] {
        var out = runs.compactMap(\.date)
        if let since = offlineSince.flatMap(HomeList.date) { out.append(since.addingTimeInterval(Self.awayAfter)) }
        out.append(heardAt.addingTimeInterval(Self.believedFor + 1))
        if let midnight = calendar.nextDate(after: now, matching: DateComponents(hour: 0), matchingPolicy: .nextTime) { out.append(midnight) }
        return out.filter { $0 > now }.sorted()
    }
}

extension HomeList.Kept {
    /// The one thing to tick in Today: the first open item of the list the agent put there last.
    public var today: (list: String, tick: HomeList.Tick)? {
        guard let list = shown.filter({ $0.todayAt != nil }).max(by: { ($0.todayAt ?? "") < ($1.todayAt ?? "") }) else { return nil }
        for (place, element) in list.elements.enumerated() {
            guard case .list(let items) = element, let n = items.firstIndex(where: { !$0.done }) else { continue }
            return (list.id, .init(element: place, item: n, text: items[n].text, done: false))
        }
        return nil
    }
}

/// The address a tap on the widget Talos carries: `talos-follow://home/<keyId>[/<thread ref>]`, in the scheme of the Lock Screen box, which is
/// registered nowhere. It opens that Mac, then the thread; it approves nothing.
extension FollowCore {
    public static func homeLink(keyId: String, ref: String?) -> URL? {
        guard UUID(uuidString: keyId)?.uuidString == keyId else { return nil }
        let thread = ref.flatMap { path(forRef: $0) == nil ? nil : "/\($0)" } ?? ""
        return URL(string: "\(linkScheme)://home/\(keyId)\(thread)")
    }

    /// Only exactly that form; nil for anything else.
    public static func parse(homeLink url: URL) -> (keyId: String, ref: String?)? {
        let parts = url.path.split(separator: "/").map(String.init)
        guard url.host == "home", let keyId = parts.first, parts.count <= 2, homeLink(keyId: keyId, ref: parts.dropFirst().first) == url else { return nil }
        return (keyId, parts.dropFirst().first)
    }
}
