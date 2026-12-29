import BridgeGuard
import TalosPushCore
import JavaScriptCore
import TalosRelayCore
import WebKit
import XCTest

@testable import App

/// The active relay is the one source for the web view, the guard, the plugin gate and the data store; each relay has its own
/// WebKit data store; a removed relay's store goes, and so does one replaced by a new scan of the same relay.
@MainActor
final class RelayRuntimeTests: XCTestCase {
    private let idA = "r_abcdefghijklmnopqrst"
    private let idB = "r_234567abcdefghijklmn"

    private func profile(_ id: String, host: String, store: UUID = UUID()) -> RelayProfile {
        RelayProfile(id: id, origin: URL(string: "https://\(host)")!, kind: .self, label: host,
                     bridgeFp: String(repeating: "A", count: 43), deviceId: "", dataStoreId: store,
                     addedAt: Date(timeIntervalSince1970: 1000))!
    }

    private final class FakeStores: RelayDataStoreAccess {
        var existing: [UUID]
        var removed: [UUID] = []
        var failing = false
        var defaultCleared = 0
        init(existing: [UUID]) { self.existing = existing }
        func clearDefault() async { defaultCleared += 1 }
        func identifiers() async -> [UUID] { existing }
        func remove(_ id: UUID) async -> Bool {
            if failing { return false }
            existing.removeAll { $0 == id }
            removed.append(id)
            return true
        }
    }

    private func runtime(_ store: RelayStore?, _ stores: RelayDataStoreAccess, allowBuildTime: Bool = false,
                         sweeps: Bool = true, onSwitch: @escaping () -> Void = {}, clearKeys: @escaping (String) -> Void = { _ in },
                         clearLegacyKeys: @escaping () -> Void = {}, pruneKeys: @escaping (Set<String>) -> Void = { _ in },
                         adoptShareToken: @escaping (String) -> Void = { _ in },
                         defaults: UserDefaults? = nil) -> RelayRuntime {
        RelayRuntime(store: { store }, dataStores: stores, allowBuildTime: allowBuildTime, sweeps: sweeps, onSwitch: onSwitch,
                     clearKeys: clearKeys, clearLegacyKeys: clearLegacyKeys, pruneKeys: pruneKeys, adoptShareToken: adoptShareToken,
                     defaults: defaults ?? freshDefaults())
    }

    private func freshDefaults() -> UserDefaults { UserDefaults(suiteName: "relay-runtime-tests-\(UUID().uuidString)")! }

    /// What the Add-relay flow does after a passing attest: the profile carries the pass time.
    private func stamped(_ p: RelayProfile) -> RelayProfile {
        var q = p
        q.lastVerifiedAt = Date(timeIntervalSince1970: 2000)
        return q
    }

    private func pending(_ p: RelayProfile) -> PendingRelay { PendingRelay(profile: stamped(p), note: nil, code: "01234567890123456789012345", verifiedAt: Date(timeIntervalSince1970: 2000)) }

    func testTheConnectScriptSpeaksOnlyToTheScannedPage() throws {
        let code = "01234567890123456789012345"
        let page = try XCTUnwrap(URL(string: "https://mine.example.com:8443/enroll#\(code)"))
        let script = try XCTUnwrap(ConnectFlag.script(for: page))
        func said(origin: String = "https://mine.example.com:8443", path: String = "/enroll", hash: String? = nil) throws -> [String] {
            let js = try XCTUnwrap(JSContext())
            js.evaluateScript("""
                var told = []; var window = { dispatchEvent: function (e) { told.push(e.type, e.detail) } }
                function CustomEvent(type, o) { this.type = type; this.detail = o.detail }
                var location = { origin: '\(origin)', pathname: '\(path)', hash: '\(hash ?? "#" + code)' }
                """)
            js.evaluateScript(script)
            XCTAssertNil(js.exception)
            let told = js.evaluateScript("told")?.toArray() as? [String] ?? []
            XCTAssertEqual(js.evaluateScript("window.talosConnect || ''")?.toString(), told.isEmpty ? "" : code)
            return told
        }
        XCTAssertEqual(try said(), ["talos:connect", code])
        XCTAssertEqual(try said(origin: "https://other.example.com"), [])
        XCTAssertEqual(try said(path: "/threads"), [])
        XCTAssertEqual(try said(hash: "#76543210765432107654321076"), [])
        XCTAssertNil(ConnectFlag.script(for: URL(string: "https://mine.example.com/enroll#'+alert(1)+'")!))
        XCTAssertNil(ConnectFlag.script(for: URL(string: "https://mine.example.com/threads#\(code)")!))
    }

    func testAFailedRemovalOfTheLastRelaysStoreIsRetriedByALaterSweep() async throws {
        let a = UUID()
        let defaults = freshDefaults()
        let store = RelayStore(backing: InMemoryKeychain())
        try store.add(profile(idA, host: "a.example.com", store: a))
        let stores = FakeStores(existing: [a])
        stores.failing = true
        try await runtime(store, stores, defaults: defaults).remove(id: idA)
        XCTAssertEqual(stores.existing, [a], "the web view still held it")
        // A sweep that still fails keeps it pending.
        let stillFailed = await runtime(store, stores, defaults: defaults).sweepOrphans()
        XCTAssertEqual(stillFailed, 1)
        // A later launch: the list is empty, yet the removed relay's store is still removed.
        stores.failing = false
        let failed = await runtime(store, stores, defaults: defaults).sweepOrphans()
        XCTAssertEqual(failed, 0)
        XCTAssertEqual(stores.removed, [a])
        // And it is not tried again.
        _ = await runtime(store, stores, defaults: defaults).sweepOrphans()
        XCTAssertEqual(stores.removed, [a])
    }

    func testAHostileRelayThatClaimsAnotherPairingsIdIsRefusedAndNothingIsCleared() throws {
        let dsA = UUID(), dsB = UUID()
        let store = RelayStore(backing: InMemoryKeychain())
        try store.add(profile(idA, host: "a.example.com", store: dsA))
        try store.add(profile(idB, host: "b.example.com", store: dsB))
        let before = try store.list()
        var cleared: [String] = [], switched = 0
        let rt = runtime(store, FakeStores(existing: []), onSwitch: { switched += 1 }, clearKeys: { cleared.append($0) })
        var hostile = profile(idA, host: "hostile.example.com")
        hostile.bridgeFp = String(repeating: "B", count: 43)
        XCTAssertThrowsError(try rt.replaced(by: pending(hostile))) {
            XCTAssertTrue(AddRelayViewController.saveError($0).contains("already on this phone"))
        }
        XCTAssertThrowsError(try rt.save(pending(hostile)))
        XCTAssertEqual(cleared, [])
        XCTAssertEqual(switched, 0)
        XCTAssertEqual(try store.list(), before)
        XCTAssertEqual(try store.active()?.id, idB)
    }

    func testRemovingAMacThatIsNotOpenClearsOnlyThatOne() async throws {
        let dsA = UUID(), dsB = UUID()
        let store = RelayStore(backing: InMemoryKeychain())
        try store.add(profile(idA, host: "a.example.com", store: dsA))
        try store.add(profile(idB, host: "b.example.com", store: dsB))
        let stores = FakeStores(existing: [dsA, dsB])
        var cleared: [String] = []
        let rt = runtime(store, stores, clearKeys: { cleared.append($0) })
        try await rt.remove(id: idA)
        XCTAssertEqual(try store.list().map(\.id), [idB])
        XCTAssertEqual(try store.active()?.id, idB, "the open one stays open")
        XCTAssertEqual(cleared, [dsA.uuidString])
        XCTAssertEqual(stores.existing, [dsB])
        XCTAssertEqual(rt.pairings()?.keyIds, [dsB.uuidString])
    }

    func testAnOlderBuildsShareTokenGoesOnlyToTheOneRelayItCanBelongTo() throws {
        let ds = UUID()
        let store = RelayStore(backing: InMemoryKeychain())
        try store.add(profile(idA, host: "a.example.com", store: ds))
        var adopted: [String] = []
        let rt = runtime(store, FakeStores(existing: []), adoptShareToken: { adopted.append($0) })
        rt.sweepKeysAtLaunch()
        XCTAssertEqual(adopted, [ds.uuidString])
        try store.add(profile(idB, host: "b.example.com"))
        rt.sweepKeysAtLaunch()
        XCTAssertEqual(adopted, [ds.uuidString], "with two relays nobody can say whose it is")
    }

    func testSameRelayIdAndSameKeyIdButAnotherOriginStillClearsTheKeys() throws {
        let ds = UUID()
        let store = RelayStore(backing: InMemoryKeychain())
        try store.add(profile(idA, host: "a.example.com", store: ds))
        var cleared: [String] = []
        try runtime(store, FakeStores(existing: []), clearKeys: { cleared.append($0) })
            .save(pending(profile(idA, host: "moved.example.com", store: ds)))
        XCTAssertEqual(cleared, [ds.uuidString], "defensive: a profile at another origin never keeps the keys of the old one")
    }

    func testTheLaunchSweepPrunesNothingWhenTheListCannotBeRead() {
        let broken = InMemoryKeychain()
        try? broken.write(Data("not json".utf8))
        var kept = 0
        runtime(RelayStore(backing: broken), FakeStores(existing: []), pruneKeys: { _ in kept += 1 }).sweepKeysAtLaunch()
        runtime(nil, FakeStores(existing: []), pruneKeys: { _ in kept += 1 }).sweepKeysAtLaunch()
        XCTAssertEqual(kept, 0, "an unreadable list is not proof that no relay owns a key")
    }

    func testADamagedListSweepsNothing() async {
        struct Damaged: KeychainBacking {
            func read() throws -> Data? { Data("x".utf8) }
            func write(_ data: Data) throws {}
            func delete() throws {}
        }
        let stores = FakeStores(existing: [UUID()])
        _ = await runtime(RelayStore(backing: Damaged()), stores).sweepOrphans()
        _ = await runtime(nil, stores).sweepOrphans()   // no Keychain at all
        XCTAssertTrue(stores.removed.isEmpty, "an unreadable list must never read as 'no relay owns any store'")
    }

    /// Removing a store deletes what is on disk, but a cookie a live network session holds in memory stayed readable through a
    /// store of the same id, so the runtime empties the store first. WebKit may refuse a removal asked for right away ("in use"; the
    /// runtime keeps that id pending), and its list of store ids can show an id again after a successful removal (a late write
    /// from the store just emptied; the launch sweep removes such an orphan), so neither is asserted here: only that the data is
    /// gone whichever answer the first call gets.
    func testTheRealStoreRemovalEmptiesTheDataWhateverWebKitAnswers() async throws {
        let id = UUID()
        try await Self.setCookie(inStoreFor: id)   // the store object is gone again when this returns
        let real = WebKitRelayDataStores()
        _ = await real.remove(id)
        let reborn = await WKWebsiteDataStore(forIdentifier: id).httpCookieStore.allCookies()
        XCTAssertEqual(reborn, [], "the data is emptied even when WebKit refused to delete the store")
        _ = await real.remove(id)
    }

    private static func setCookie(inStoreFor id: UUID) async throws {
        let cookie = try XCTUnwrap(HTTPCookie(properties: [.domain: "a.example.com", .path: "/", .name: "k", .value: "v", .secure: "TRUE"]))
        await WKWebsiteDataStore(forIdentifier: id).httpCookieStore.setCookie(cookie)
    }
}
