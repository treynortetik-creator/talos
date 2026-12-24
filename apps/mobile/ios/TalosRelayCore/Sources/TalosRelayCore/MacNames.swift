import Foundation

/// What the phone calls each Mac: the name its setup link carried (or one typed here), kept in `RelayProfile.name`; "Mac" for a pairing
/// made before names. Two the same: the later one gets a number when it is added, and a stored name never changes because another Mac
/// is removed. The name is text a stranger could have written, so it is always cleaned, and only ever shown as text (never as HTML, in a
/// path or in an address), kept on this phone, and never put in a log, an error or a report.
public enum MacNames {
    public static let fallback = "Mac"
    static let longest = 40

    /// One line of printable characters, at most 40: control, format (direction changing included) and every kind of space become one
    /// space, then the ends are trimmed. nil when nothing is left.
    public static func clean(_ raw: String) -> String? {
        var out = String.UnicodeScalarView()
        var gap = false
        for u in raw.unicodeScalars {
            switch u.properties.generalCategory {
            case .control, .format, .spaceSeparator, .lineSeparator, .paragraphSeparator, .surrogate, .privateUse, .unassigned:
                gap = true
            default:
                if gap, !out.isEmpty { out.append(" ") }
                gap = false
                out.append(u)
            }
        }
        let chars = Array(String(out))
        guard !chars.isEmpty else { return nil }
        return chars.count > longest ? String(chars.prefix(longest - 1)) + "\u{2026}" : String(chars)
    }

    public static func name(of profile: RelayProfile) -> String { profile.name ?? fallback }

    public static func name(ofKeyId keyId: String, in profiles: [RelayProfile]) -> String? {
        profiles.first { $0.keyId == keyId }.map(name(of:))
    }

    /// The name to show next to a thread, or nil when there is only one Mac (everything reads as before).
    public static func shown(forKeyId keyId: String, in profiles: [RelayProfile]) -> String? {
        profiles.count > 1 ? name(ofKeyId: keyId, in: profiles) : nil
    }

    /// `wanted` as it is, or with the first free number ("Mac 2", "Studio 2"). Not case sensitive.
    static func unique(_ wanted: String, among others: [RelayProfile]) -> String {
        let taken = Set(others.map { name(of: $0).lowercased() })
        var n = 1
        var candidate = wanted
        while taken.contains(candidate.lowercased()) {
            n += 1
            candidate = "\(wanted) \(n)"
        }
        return candidate
    }
}
