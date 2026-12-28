import Foundation
import TalosPushCore
import TalosRelayCore

/// What the widget keeps and fetches, for every paired Mac that has a key. The last copy and the taps not sent yet live in this
/// extension's own folder, sealed with the Mac's key (`HomeList.Key.seal`): with the key gone they cannot be read, and are deleted here.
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

    /// A drawing right after a fetch (a tap, or several widgets) does not ask again.
    private static let freshFor: TimeInterval = 10
    private var askedAt: [String: Date] = [:]
    /// Pairings whose taps are on their way: a second pass would send the same ones twice.
    private var sending = Set<String>()
    /// Counts the taps, so an answer that was already on its way at one is not taken for the newest.
    private var taps = 0

    nonisolated static func macs() -> [Mac] {
        guard let profiles = try? NativeKeyStore.relayStore()?.list() else { return [] }
        return profiles.compactMap { p in
            HomeListKeys.load(keyId: p.keyId).map { Mac(keyId: p.keyId, origin: p.origin, name: MacNames.shown(forKeyId: p.keyId, in: profiles), key: $0) }
        }
    }

    /// The Mac the widgets Talos and Today show: the one Talos is on, else the first with a key.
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

    /// The `keyId` of each Mac this phone holds no word of: its server refuses the key, or was never reached.
    func silent() -> [String] { Self.macs().filter { kept($0).heardAt == nil }.map(\.keyId) }

    private func update(_ mac: Mac, _ change: (inout HomeList.Kept) -> Void) {
        var kept = kept(mac)
        change(&kept)
        guard let folder = Self.folder, let file = file(mac), let sealed = mac.key.seal(kept) else { return }
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? sealed.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// The list the widgets of this size without a choice of their own keep, as `HomeListEntity.id`.
    func first(size: String) -> String? {
        for mac in Self.macs() { if let list = kept(mac).first?[size] { return HomeListEntity.id(mac, list) } }
        return nil
    }

    /// `id`: the list to keep for this size; nil forgets it.
    func keep(first id: String?, size: String) {
        for mac in Self.macs() {
            let list = id.flatMap { id in kept(mac).lists.first { HomeListEntity.id(mac, $0.id) == id }?.id }
            if kept(mac).first?[size] != list { update(mac) { $0.keep(first: list, size: size) } }
        }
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

    private func ask(_ mac: Mac, _ path: String, body: Data? = nil) async -> (status: Int, data: Data)? {
        guard let url = URL(string: path, relativeTo: mac.origin) else { return nil }
        var r = URLRequest(url: url)
        r.setValue("Bearer \(mac.key.secret)", forHTTPHeaderField: "Authorization")
        if let body {
            r.httpMethod = "POST"
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        guard let (data, response) = try? await Self.session.data(for: r), let http = response as? HTTPURLResponse else { return nil }
        return (http.statusCode, data)
    }

    /// Sends the taps this phone still holds. What the server took, or can never take, is dropped; the rest waits for the next time.
    private func send(_ mac: Mac) async {
        guard sending.insert(mac.keyId).inserted else { return }
        defer { sending.remove(mac.keyId) }
        // a tap made while others are on their way is found by the next look
        while let (list, all) = kept(mac).unsent.first {
            let ticks = Array(all.prefix(HomeList.ticksPerPost))
            guard let body = HomeList.body(ticks: ticks, list: list), let answer = await ask(mac, "/api/widgets/ticks", body: body) else { return }
            if answer.status == 401 { return close(mac) }
            guard [200, 400, 404].contains(answer.status) else { return }
            update(mac) { $0.sent(ticks, list: list) }
        }
    }

    /// The server no longer knows this key (signed out elsewhere, or this phone was removed): the words go.
    private func close(_ mac: Mac) {
        if let file = file(mac) { try? FileManager.default.removeItem(at: file) }
    }

    /// Taps out, then the lists in. Without an answer the last copy stays.
    func refresh() async {
        let macs = Self.macs()
        sweep(macs)
        for mac in macs {
            await send(mac)
            // no copy to draw from (signed out and in again: another key): asked at once
            if let at = askedAt[mac.keyId], Date().timeIntervalSince(at) < Self.freshFor, kept(mac).heardAt != nil { continue }
            let before = taps
            guard let answer = await ask(mac, "/api/widgets") else { continue }
            if answer.status == 401 { close(mac); continue }
            // a tap made while this was on its way may be missing in it: the drawing after that tap asks again
            guard answer.status == 200, let lists = HomeList.lists(from: answer.data), taps == before else { continue }
            askedAt[mac.keyId] = Date()
            update(mac) { $0.replace(lists, day: HomeList.day(from: answer.data)) }
        }
    }

    /// A tap on the Home Screen: kept first, then sent if it can be.
    func tap(_ tick: HomeList.Tick, list: String, keyId: String) async {
        guard let mac = Self.macs().first(where: { $0.keyId == keyId }) else { return }
        taps += 1
        askedAt[keyId] = nil
        update(mac) { $0.tap(tick, list: list) }
        await send(mac)
    }
}
