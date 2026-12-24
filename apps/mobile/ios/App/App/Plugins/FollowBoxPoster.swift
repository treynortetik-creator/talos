import Foundation
import TalosPushCore
import TalosRelayCore
import UIKit

/// Tells the server a Lock Screen box's own token without any page (#1713, `FollowOutbox` for the rules). Woken in the background by the
/// start push, the app gets the box's token from iOS and posts it itself to the pairing its mark names.
///
/// The address comes only from the stored profile of that mark; an unknown mark sends nothing (and what waited for it is dropped). The
/// session is its own: no cookies, no cache, no redirects (a redirect could leave the address the owner confirmed), https only. Background
/// time is asked for around the work. A request that could not be answered stays in the vault and is tried again at the next wake or
/// opening. Ticket and token are never logged and never put in an error.
@available(iOS 17.2, *)
final class FollowBoxPoster {
    static let shared = FollowBoxPoster()

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ s: URLSession, task: URLSessionTask, willPerformHTTPRedirection r: HTTPURLResponse,
                        newRequest: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    }

    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        // a background wake gives about 30 seconds: one try, a short wait and one more try fit well inside it
        c.timeoutIntervalForRequest = 8
        c.timeoutIntervalForResource = 8
        c.waitsForConnectivity = false
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: c, delegate: NoRedirect(), delegateQueue: nil)
    }()

    private let gate = NSLock()
    private var running = false
    private var again = false

    /// Sends what is waiting. Calling it while it runs asks for one more pass. Does nothing while the vault cannot be read.
    func drain() {
        gate.lock()
        if running { again = true; gate.unlock(); return }
        running = true
        gate.unlock()
        var task = UIBackgroundTaskIdentifier.invalid
        let taskLock = NSLock()
        let finish = {
            taskLock.lock(); let t = task; task = .invalid; taskLock.unlock()
            if t != .invalid { UIApplication.shared.endBackgroundTask(t) }
        }
        let started = UIApplication.shared.beginBackgroundTask(withName: "talos.follow.box") { finish() }
        taskLock.lock(); task = started; taskLock.unlock()
        Task.detached { [weak self] in
            await self?.run()
            finish()
        }
    }

    private func run() async {
        while true {
            await pass()
            gate.lock()
            if again { again = false; gate.unlock(); continue }
            running = false
            gate.unlock()
            return
        }
    }

    private func pass() async {
        // One request at a time until nothing is left that can go. A request that cannot be answered now is kept and its box is skipped for
        // the rest of this pass (one Mac's unreachable server never holds up another's); a pass starts no new request after about 20 seconds.
        let began = Date()
        var count = 0
        // two rounds: a box that could not be reached gets one more try after a short wait
        for round in 0..<2 {
            if round == 1 { try? await Task.sleep(nanoseconds: 1_000_000_000) }
            var skipping = Set<String>()
            while count < 40, Date().timeIntervalSince(began) < 20 {
                count += 1
                if await sendNext(skipping: &skipping) == false { break }
            }
            if skipping.isEmpty { return }
        }
    }

    /// Sends the next request that can go. False when nothing is left (or the vault cannot be read).
    private func sendNext(skipping: inout Set<String>) async -> Bool {
        guard let saved = FollowVault.load(), let request = saved.outbox.next(skipping: skipping) else { return false }
        guard let url = Self.address(forMark: request.mark), let body = FollowBoxPost.body(request) else {
            // an unknown mark, or an address that is not https: nothing is sent, and what waited for that mark is dropped
            FollowVault.update { $0.outbox.drop(mark: request.mark) }
            return true
        }
        let outcome = FollowOutbox.outcome(status: await Self.post(url, body))
        FollowVault.update { $0.outbox.result(request, outcome, now: Date()) }
        if outcome == .retry { skipping.insert(request.boxId) }
        return true
    }

    /// The pairing's own stored address for a mark this phone made, as the box route's address. nil for any other mark.
    static func address(forMark mark: String) -> URL? {
        guard let keyId = FollowMarks(store: UserDefaultsMarkStore()).keyId(forMark: mark),
              let profiles = try? NativeKeyStore.relayStore()?.list(),
              let profile = profiles.first(where: { $0.keyId == keyId }) else { return nil }
        return FollowBoxPost.url(origin: profile.origin)
    }

    /// The HTTP status, or nil when there was no answer.
    private static func post(_ url: URL, _ body: Data) async -> Int? {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        request.httpMethod = "POST"
        request.httpBody = body
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        guard let (_, response) = try? await session.data(for: request), let http = response as? HTTPURLResponse else { return nil }
        return http.statusCode
    }
}
