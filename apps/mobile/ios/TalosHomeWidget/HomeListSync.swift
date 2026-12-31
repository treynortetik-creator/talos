import Foundation
import TalosPushCore
import TalosRelayCore

/// What the widget keeps and fetches, for every paired Mac that has a key. The last copy lives in this
/// extension's own folder, sealed with the Mac's key (`HomeList.Key.seal`): with the key gone it cannot be read, and is deleted here.
/// It talks only to the paired Mac's own server, with the narrow key, no cookie, and follows no redirect.
actor HomeListSync {
    static let shared = HomeListSync()

    struct Mac: Sendable {
        let keyId: String
        let origin: URL
        /// The owner's name for this Mac, when the phone has more than one.
        let name: String?
        let key: HomeList.Key
    }

    /// A drawing right after a fetch (several widgets) does not ask again.
    private static let freshFor: TimeInterval = 10
    private var askedAt: [String: Date] = [:]

    nonisolated static func macs() -> [Mac] {
        guard let profiles = try? NativeKeyStore.relayStore()?.list() else { return [] }
        return profiles.compactMap { p in
            HomeListKeys.load(keyId: p.keyId).map { Mac(keyId: p.keyId, origin: p.origin, name: MacNames.shown(forKeyId: p.keyId, in: profiles), key: $0) }
        }
    }

    /// The Mac the widget shows: the one Talos is on, else the first with a key.
    nonisolated static func current() -> Mac? {
        let macs = macs()
        let active = (try? NativeKeyStore.relayStore()?.active())??.keyId
        return macs.first { $0.keyId == active } ?? macs.first
    }

    // MARK: on this phone

    private nonisolated static var folder: URL? {
        try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("home-lists", isDirectory: true)
    }

    private func file(_ mac: Mac) -> URL? { Self.folder?.appendingPathComponent("\(mac.keyId).sealed") }

    func kept(_ mac: Mac) -> HomeList.Kept {
        file(mac).flatMap { try? Data(contentsOf: $0) }.flatMap(mac.key.open) ?? HomeList.Kept()
    }

    private func update(_ mac: Mac, _ change: (inout HomeList.Kept) -> Void) {
        var kept = kept(mac)
        change(&kept)
        guard let folder = Self.folder, let file = file(mac), let sealed = mac.key.seal(kept) else { return }
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? sealed.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Files of a Mac that was removed or signed out. Only when the list of Macs could be read (not before the first unlock).
    private func sweep(_ macs: [Mac]) {
        guard (try? NativeKeyStore.relayStore()?.list()) != nil, let folder = Self.folder,
              let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) else { return }
        let kept = Set(macs.map { "\($0.keyId).sealed" })
        for file in files where !kept.contains(file.lastPathComponent) { try? FileManager.default.removeItem(at: file) }
    }

    // MARK: with the server

    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.urlCache = nil
        c.timeoutIntervalForRequest = 6
        c.timeoutIntervalForResource = 10
        return URLSession(configuration: c, delegate: NoRedirect(), delegateQueue: nil)
    }()

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) { completionHandler(nil) }
    }

    private func ask(_ mac: Mac, _ path: String) async -> (status: Int, data: Data)? {
        guard let url = URL(string: path, relativeTo: mac.origin) else { return nil }
        var r = URLRequest(url: url)
        r.setValue("Bearer \(mac.key.secret)", forHTTPHeaderField: "Authorization")
        guard let (data, response) = try? await Self.session.data(for: r), let http = response as? HTTPURLResponse else { return nil }
        return (http.statusCode, data)
    }

    /// The server no longer knows this key (signed out elsewhere, or this phone was removed): the words go.
    private func close(_ mac: Mac) {
        if let file = file(mac) { try? FileManager.default.removeItem(at: file) }
    }

    /// Without an answer the last copy stays.
    func refresh() async {
        let macs = Self.macs()
        sweep(macs)
        for mac in macs {
            // no copy to draw from (signed out and in again: another key): asked at once
            if let at = askedAt[mac.keyId], Date().timeIntervalSince(at) < Self.freshFor, kept(mac).heardAt != nil { continue }
            guard let answer = await ask(mac, "/api/widgets") else { continue }
            if answer.status == 401 { close(mac); continue }
            guard answer.status == 200, let day = HomeList.day(from: answer.data) else { continue }
            askedAt[mac.keyId] = Date()
            update(mac) { $0 = HomeList.Kept(day: day, heardAt: Date()) }
        }
    }
}
