// Ported from t3code apps/mobile-nitro/ios/ReactNitroWidgets/HomeWidget.swift (tolerant reading), HomeWidgetInteractions.swift (the edits store), commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import CryptoKit
import Foundation

/// The owner's lists on the Home Screen (packages/protocol/src/widgets.ts): what the widget reads, keeps and sends, with no view and no
/// Keychain, so it is tested on any Mac.
public enum HomeList {
    /// Reads an array and leaves out what it cannot read, so something newer never blanks the widget.
    struct Lossy<Element: Decodable>: Decodable {
        let values: [Element]
        private struct Skip: Decodable { init(from decoder: Decoder) throws {} }

        init(from decoder: Decoder) throws {
            var container = try decoder.unkeyedContainer()
            var values: [Element] = []
            while !container.isAtEnd {
                if let value = try? container.decode(Element.self) { values.append(value) } else { _ = try container.decode(Skip.self) }
            }
            self.values = values
        }
    }

    public struct Item: Codable, Hashable, Sendable {
        public let text: String
        public var done: Bool
    }

    /// `other`: something newer than this app. It keeps its place, because a tick names its list by place.
    public enum Element: Codable, Hashable, Sendable {
        case text(String)
        case list([Item])
        case other

        private enum Keys: String, CodingKey { case type, text, items }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            switch try? c.decode(String.self, forKey: .type) {
            case "text": self = (try? c.decode(String.self, forKey: .text)).map(Element.text) ?? .other
            // all or nothing: an item left out would shift the places of the ones after it
            case "list": self = (try? c.decode([Item].self, forKey: .items)).map(Element.list) ?? .other
            default: self = .other
            }
        }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: Keys.self)
            switch self {
            case .text(let text):
                try c.encode("text", forKey: .type)
                try c.encode(text, forKey: .text)
            case .list(let items):
                try c.encode("list", forKey: .type)
                try c.encode(items, forKey: .items)
            case .other: try c.encode("other", forKey: .type)
            }
        }
    }

    public struct List: Codable, Hashable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public var elements: [Element]
        /// ISO 8601 in UTC with milliseconds, as the Mac writes it, so it sorts as text.
        public let updatedAt: String
        /// When the agent put it in Today, in the same form.
        public let todayAt: String?

        enum CodingKeys: String, CodingKey { case id, title, elements, updatedAt = "updated_at", todayAt = "today_at" }
    }

    /// One tap, as the server takes it. It names the place and the words it was made on, and when (`stamp`), so one that waited never
    /// undoes a newer change.
    public struct Tick: Codable, Hashable, Sendable {
        public let element: Int
        public let item: Int
        public let text: String
        public let done: Bool
        public let at: String?

        public init(element: Int, item: Int, text: String, done: Bool, at: String? = nil) {
            self.element = element
            self.item = item
            self.text = text
            self.done = done
            self.at = at
        }
    }

    /// What this phone keeps for one paired Mac: the last copy, and the taps the server has not taken yet, by list, oldest first.
    public struct Kept: Codable, Equatable, Sendable {
        public private(set) var lists: [List] = []
        public private(set) var unsent: [String: [Tick]] = [:]
        /// How the agent was, and when this phone heard it.
        public private(set) var day: HomeDay?
        public private(set) var heardAt: Date?
        /// The list a widget without a choice of its own showed first, by widget size: it keeps that one. Optional, for copies older than it.
        public private(set) var first: [String: String]?

        public init() {}

        /// nil: the size is free again, and the next widget of that size starts anew.
        public mutating func keep(first list: String?, size: String) {
            var all = first ?? [:]
            all[size] = list
            first = all
        }

        /// The lists as the owner left them, the one changed last first.
        public var shown: [List] {
            lists.map { Self.with(unsent[$0.id] ?? [], in: $0) }.sorted { $0.updatedAt > $1.updatedAt }
        }

        /// The list with every tick whose item still has the same place and the same words.
        private static func with(_ ticks: [Tick], in list: List) -> List {
            var list = list
            for tick in ticks {
                guard list.elements.indices.contains(tick.element), case .list(var items) = list.elements[tick.element],
                      items.indices.contains(tick.item), items[tick.item].text == tick.text else { continue }
                items[tick.item].done = tick.done
                list.elements[tick.element] = .list(items)
            }
            return list
        }

        /// A tap. The newest one on an item is the only one kept.
        public mutating func tap(_ tick: Tick, list: String) {
            var ticks = (unsent[list] ?? []).filter { !($0.element == tick.element && $0.item == tick.item) }
            ticks.append(tick)
            unsent[list] = ticks
        }

        /// The server took these, or never will. They stay in the last copy; one tapped again meanwhile is another tick, and stays unsent.
        public mutating func sent(_ ticks: [Tick], list: String) {
            lists = lists.map { $0.id == list ? Self.with(ticks, in: $0) : $0 }
            let left = (unsent[list] ?? []).filter { !ticks.contains($0) }
            unsent[list] = left.isEmpty ? nil : left
        }

        /// The server's lists take the place of all of these. Taps on a list that is gone go with it.
        public mutating func replace(_ fresh: [List], day: HomeDay? = nil, at now: Date = Date()) {
            lists = fresh
            self.day = day
            heardAt = now
            unsent = unsent.filter { id, _ in fresh.contains { $0.id == id } }
        }
    }

    /// `{"widgets": [...]}`; nil for anything else (an error page, a captive portal).
    public static func lists(from data: Data) -> [List]? {
        struct Answer: Decodable { let widgets: Lossy<List> }
        return (try? JSONDecoder().decode(Answer.self, from: data))?.widgets.values
    }

    /// A time as the server reads it.
    public static func stamp(_ date: Date = Date()) -> String {
        date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }

    /// `now`: this phone's clock, so the server knows how long ago each tap was even when the clock is off.
    /// The same answer's word on the agent; nil from a server that does not say.
    public static func day(from data: Data) -> HomeDay? {
        struct Answer: Decodable { let glance: HomeDay }
        return (try? JSONDecoder().decode(Answer.self, from: data))?.glance
    }

    /// A time as the server writes it.
    public static func date(_ stamp: String) -> Date? {
        (try? Date(stamp, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(stamp, strategy: .iso8601))
    }

    public static func body(ticks: [Tick], list: String, now: Date = Date()) -> Data? {
        struct Body: Encodable { let widget_id: String; let now: String; let ticks: [Tick] }
        return try? JSONEncoder().encode(Body(widget_id: list, now: stamp(now), ticks: ticks))
    }

    /// The server takes this many ticks at once (WIDGET_LIMITS.items).
    public static let ticksPerPost = 30

    // MARK: the narrow key

    /// This phone's key for one paired Mac's server, as the Keychain holds it. `chosen`: the list the owner is about to put on the Home Screen.
    public struct Key: Codable, Equatable, Sendable {
        public let id: String
        public let secret: String
        public var chosen: String?
        public var chosenAt: Date?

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

extension HomeList.Lossy: Encodable where Element: Encodable {
    func encode(to encoder: Encoder) throws { try values.encode(to: encoder) }
}
extension HomeList.Lossy: Equatable where Element: Equatable {}
extension HomeList.Lossy: Sendable where Element: Sendable {}
