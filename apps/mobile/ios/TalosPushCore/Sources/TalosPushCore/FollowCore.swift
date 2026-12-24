import CryptoKit
import Foundation

// The Lock Screen box on the phone (#1713; packages/protocol/src/follow.ts is the other half). Everything here is pure: no ActivityKit, no
// Keychain, no UIKit, so `swift test` runs it on any Mac. The widget extension reads each row's name through it, and the app turns a tap
// on the box into an in-app path through it.

public enum FollowCore {
    /// What the box says for a thread whose name could not be opened, or that the owner's setting keeps out of it.
    public static let unnamed = "A thread"
    /// The AAD kind of a row's name seal (FOLLOW_SEAL_KIND): a seal made for a notification never opens as a name.
    public static let sealKind = "follow"
    /// The names the widget draws; at most this long (the relay clips at 60).
    public static let nameMaxChars = 60

    public enum Tone: Equatable, Sendable { case working, waits, done, stopped, noNews }

    /// An unknown code (a newer relay's) reads as No news rather than as something it is not.
    public static func tone(_ code: String) -> Tone {
        switch code {
        case "working": return .working
        case "waits": return .waits
        case "done": return .done
        case "stopped": return .stopped
        default: return .noNews
        }
    }

    public static func words(_ tone: Tone) -> String {
        switch tone {
        case .working: return "Working"
        case .waits: return "Waits for you"
        case .done: return "Done"
        case .stopped: return "Stopped"
        case .noNews: return "No news"
        }
    }

    /// The name inside a row's seal, or `unnamed` for no seal, no key, a seal made for something else, or an empty name. Never throws, never
    /// returns anything but a short single-line name.
    public static func name(seal: [String: Any]?, candidates: [RichPush.SealCandidate]) -> String {
        guard let seal, let opened = RichPush.open(envelope: seal, candidates: candidates, kind: sealKind, cardId: nil),
              let raw = opened.content.subtitle else { return unnamed }
        let line = raw.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        let clean = line.trimmingCharacters(in: .whitespaces)
        return clean.isEmpty ? unnamed : String(clean.prefix(nameMaxChars))
    }

    /// The pairing whose key opens the first row's seal: the Mac the box belongs to (nothing the box says about itself is believed). nil when
    /// no seal opens.
    public static func pairing(seals: [[String: Any]?], candidates: [RichPush.SealCandidate]) -> String? {
        for seal in seals {
            if let seal, let opened = RichPush.open(envelope: seal, candidates: candidates, kind: sealKind, cardId: nil) { return opened.keyId }
        }
        return nil
    }

    /// How the Dynamic Island mark and the box's header count the rows: who waits, who works.
    public static func summary(codes: [String]) -> String {
        let tones = codes.map(tone)
        let waits = tones.filter { $0 == .waits }.count
        if waits > 0 { return "\(waits) waits" }
        let working = tones.filter { $0 == .working }.count
        if working > 0 { return "\(working) working" }
        if tones.contains(.stopped) { return "Stopped" }
        if tones.contains(.done) { return "Done" }
        return "No news"
    }

    // MARK: a tap on the box

    static let refPattern = try! NSRegularExpression(pattern: "^r_[A-Za-z0-9_-]{16}$")

    /// A row's opaque reference (the relay's `r_...`). A tap on the box opens a thread only by one of these; nothing a tap brings is trusted.
    public static func isRef(_ s: String) -> Bool {
        refPattern.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    /// The in-app path for a row reference, or nil. Opening a thread is all a tap can do: nothing here approves.
    public static func path(forRef ref: String) -> String? { isRef(ref) ? "/open/\(ref)" : nil }

    // MARK: the address a tap on the box carries

    /// The scheme of the box's own address. It is NOT registered for the app (no URL types): the widget sets it as its `widgetURL`, and the
    /// system hands it to the app that contains the widget. It is made of the box's opaque mark and a row reference, nothing else.
    public static let linkScheme = "talos-follow"

    /// `talos-follow://open/<mark>/<row ref>`, or nil when either is not in its exact shape.
    public static func link(mark: String?, ref: String) -> URL? {
        guard let mark, FollowMarks.isMark(mark), isRef(ref) else { return nil }
        return URL(string: "\(linkScheme)://open/\(mark)/\(ref)")
    }

    /// What an address of this scheme asks for, read as text from outside: only exactly `talos-follow://open/<mark>/<ref>` (the row optional)
    /// gives a mark. nil for anything else of the scheme (the app then shows its list); the caller sends other schemes on.
    public static func parse(link url: URL) -> (mark: String, ref: String?)? {
        guard url.scheme == linkScheme, url.user == nil, url.password == nil, url.port == nil, url.query == nil, url.fragment == nil,
              url.host == "open" else { return nil }
        let parts = url.path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count >= 2, parts[0] == "", FollowMarks.isMark(parts[1]) else { return nil }
        if parts.count == 2 { return (parts[1], nil) }
        guard parts.count == 3, isRef(parts[2]) else { return nil }
        return (parts[1], parts[2])
    }
}
