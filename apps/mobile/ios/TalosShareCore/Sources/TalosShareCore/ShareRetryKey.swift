import CryptoKit
import Foundation

/// The `Idempotency-Key` of a share. One random id per share, the same on every retry of that same share, so a send whose
/// reply was lost (the relay may already have stored it) is not stored twice. If anything in the share changes between tries
/// (the owner edits the note), the id changes: the relay would otherwise answer the edit with the first version. The id is
/// random and carries nothing from the share.
///
/// With `file`, an id is kept there from before the upload until `confirmed()`: when iOS ends the share sheet half way, sharing
/// the same thing again still carries it. Kept is only a digest of the share, never the share.
public struct ShareRetryKey: Sendable {
    struct Kept: Codable { var key: String, at: Date }
    /// Shorter than the relay remembers an id (`KEY_KEPT_MS` in apps/relay/src/core/share.ts).
    static let keptFor: TimeInterval = 86_400

    private var last: (payload: SharePayload, key: String)?
    private let file: URL?

    public init(file: URL? = nil) { self.file = file }

    /// `to`: the relay it goes to; the same share for another Mac is another share.
    public mutating func key(for payload: SharePayload, to relay: URL? = nil) -> String {
        if let last, last.payload == payload { return last.key }
        var kept = load()
        let digest = file == nil ? nil : Self.digest(payload, relay)
        let key = digest.flatMap { kept[$0]?.key } ?? UUID().uuidString
        last = (payload, key)
        if let digest {
            kept[digest] = Kept(key: key, at: kept[digest]?.at ?? Date())
            save(kept)
        }
        return key
    }

    /// The relay has the share: sharing the same thing again is a new share.
    public mutating func confirmed() {
        guard let key = last?.key else { return }
        last = nil
        let kept = load()
        let rest = kept.filter { $0.value.key != key }
        if rest.count != kept.count { save(rest) }
    }

    private func load() -> [String: Kept] {
        guard let file, let data = try? Data(contentsOf: file) else { return [:] }
        let all = (try? JSONDecoder().decode([String: Kept].self, from: data)) ?? [:]
        return all.filter { abs($0.value.at.timeIntervalSinceNow) < Self.keptFor }
    }

    private func save(_ kept: [String: Kept]) {
        guard let file, let data = try? JSONEncoder().encode(kept) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Not `.completeFileProtection`: the answer can come after the phone was locked.
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// nil when a file cannot be read: that share then has an id for this sheet only.
    private static func digest(_ p: SharePayload, _ relay: URL?) -> String? {
        var all = SHA256()
        func add(_ data: Data) {
            all.update(data: Data("\(data.count):".utf8))
            all.update(data: data)
        }
        for s in [relay?.absoluteString, p.text, p.url, p.title, p.note] { add(Data((s.map { "=" + $0 } ?? "").utf8)) }
        for f in p.files {
            guard let bytes = try? Data(contentsOf: f.url, options: .mappedIfSafe) else { return nil }
            add(Data(f.filename.utf8))
            add(Data(f.mimeType.utf8))
            add(Data(SHA256.hash(data: bytes)))
        }
        return all.finalize().map { String(format: "%02x", $0) }.joined()
    }
}
