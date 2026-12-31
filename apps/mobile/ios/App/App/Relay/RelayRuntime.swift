import BridgeGuard
import Foundation
import TalosPushCore
import TalosRelayCore
import WebKit

/// Where the shell finds the relay it is on (BYOR.md 3.1, 10d). One resolution, `ActiveRelay`, feeds the web view's start URL,
/// the bridge guard, the navigation gate, the plugin gate and the web view's data store. The origin is set only by the native
/// scan (`AddRelayViewController.handle(link:)`, which saves a profile); nothing here reads a page, a deep link or a plugin
/// argument.

/// WebKit's per-relay data stores, behind a protocol so tests can stand in for them.
@MainActor
protocol RelayDataStoreAccess {
    func identifiers() async -> [UUID]
    /// False when the store could not be removed (for example a web view still uses it).
    func remove(_ id: UUID) async -> Bool
    /// The app's old shared store (what the build-time relay used before relays had their own).
    func clearDefault() async
}

@MainActor
struct WebKitRelayDataStores: RelayDataStoreAccess {
    func identifiers() async -> [UUID] { await WKWebsiteDataStore.allDataStoreIdentifiers }
    func remove(_ id: UUID) async -> Bool {
        // Removing the store deletes what is on disk; cookies and caches a live network session still holds in memory stay
        // readable by a store of the same id until the app restarts, so the data is emptied first.
        await Self.empty(id)
        do {
            try await WKWebsiteDataStore.remove(forIdentifier: id)
            return true
        } catch {
            return false
        }
    }

    private static func empty(_ id: UUID) async {
        let store = WKWebsiteDataStore(forIdentifier: id)
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }

    func clearDefault() async {
        let store = WKWebsiteDataStore.default()
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }
}

@MainActor
struct RelayRuntime {
    var store: () -> RelayStore?
    var dataStores: RelayDataStoreAccess
    /// A development build may load its build-time URL while nothing is paired. A release build never does.
    var allowBuildTime: Bool
    /// False for the in-memory DEBUG stub, whose list is empty again on every launch: a sweep against it would delete real stores.
    var sweeps = true
    /// Runs when a different relay is saved: a share token that names no pairing goes, so the extension never acts against the new relay
    /// with another relay's proof. The share token, notification keys and grant of a pairing are named by `RelayProfile.keyId`, so they
    /// are not cleared here: they stay with their own pairing.
    var onSwitch: () -> Void = RelayRuntime.clearRelayBoundNativeState
    /// Deletes one pairing's notification keys, grant, share token and opened words on the lock screen, by key id (the relay was removed or
    /// replaced). Its Lock Screen box ends at once and its mark goes too, and
    /// so do the words of its widget on the Home Screen.
    var clearKeys: (String) -> Void = {
        _ = NativeKeyStore.clearAll(keyId: $0)
        try? KeychainTokenStore.clear(keyId: $0)
        HomeListKeys.clear(keyId: $0)
        TalosPushCenter.removeWords(ofKeyId: $0)
        if #available(iOS 17.2, *) { let id = $0; Task { await FollowCleanup.forget(keyId: id) } }
    }
    /// Deletes the notification keys the single-relay builds made. They are never adopted: a relay the owner has left may know them.
    var clearLegacyKeys: () -> Void = NativeKeyStore.clearLegacy
    /// Deletes the keys and share token of every pairing not in the set (the sweep at launch).
    var pruneKeys: (Set<String>) -> Void = {
        NativeKeyStore.removeKeys(exceptKeyIds: $0)
        KeychainTokenStore.removeTokens(exceptKeyIds: $0)
        HomeListKeys.clear(exceptKeyIds: $0)
        if #available(iOS 17.2, *) { let kept = $0; Task { await FollowCleanup.forgetAll(exceptKeyIds: kept) } }
    }
    /// Gives the one share token older builds kept to the pairing it came from.
    var adoptShareToken: (String) -> Void = KeychainTokenStore.adoptUnnamed
    /// Holds the data stores whose removal failed (a web view still used them), so a later launch tries again.
    var defaults: UserDefaults = .standard
    private static let pendingKey = "talos.relay.pendingStoreRemovals"
    /// Set for good once a Mac was removed here: that Mac may still send this phone notifications.
    private static let removedKey = "talos.relay.removedOne"

    private var pendingRemovals: [UUID] {
        get { (defaults.stringArray(forKey: Self.pendingKey) ?? []).compactMap(UUID.init(uuidString:)) }
        nonmutating set { defaults.set(newValue.map(\.uuidString), forKey: Self.pendingKey) }
    }

    /// The pairings a notification can be from. nil when the list cannot be read.
    func pairings() -> PushCore.Pairings? {
        guard let store = store() else { return PushCore.Pairings(keyIds: []) }
        guard let profiles = try? store.list() else { return nil }
        return PushCore.Pairings(keyIds: profiles.map(\.keyId), removedOne: defaults.bool(forKey: Self.removedKey))
    }

    static func clearRelayBoundNativeState() {
        try? KeychainTokenStore.clear(keyId: nil)
    }

    static var live: RelayRuntime {
        var store: () -> RelayStore? = {
            KeychainTokenStore.group().map { RelayStore(backing: SystemKeychain(accessGroup: $0)) }
        }
        #if DEBUG
        // The simulator's unsigned build has no Keychain group; the DEBUG hook keeps its list in memory.
        var sweeps = true
        if DebugAddRelay.memoryRelays || DebugAddRelay.stub() != nil { store = { DebugAddRelay.store }; sweeps = false }
        let allowBuildTime = true
        #else
        let sweeps = true
        let allowBuildTime = false
        #endif
        return RelayRuntime(store: store, dataStores: WebKitRelayDataStores(), allowBuildTime: allowBuildTime, sweeps: sweeps)
    }

    func active(buildTimeURL: URL?) -> ActiveRelay? {
        ActiveRelay.resolve(store: store(), buildTimeURL: buildTimeURL, allowBuildTime: allowBuildTime)
    }

    /// The stored pairings saving this one would replace, for the owner to read first. Throws when it may not be saved
    /// (`RelayStore.replaced(by:)`).
    func replaced(by pending: PendingRelay) throws -> [RelayProfile] { try store()?.replaced(by: pending.profile) ?? [] }

    /// Saves a scanned relay beside the others and makes it active. The keys and share token of every pairing that left the list go (the
    /// same relay scanned again), and so do those of one whose address changed: the new pairing must never reach the old one's keys or
    /// grant. A new scan has a new key id (the phone mints it), so its keys are new either way. The other pairings keep theirs, and a
    /// relay that only claims another's id is refused. Nothing is cleared when the save fails.
    func save(_ pending: PendingRelay) throws {
        guard let store = store() else { throw RelayRuntimeError.noStore }
        let before = (try? store.list()) ?? []
        let old = try? store.active()
        try AddRelayFlow.save(pending, in: store)
        if old?.id != pending.profile.id || old?.origin != pending.profile.origin { onSwitch() }
        // An unreadable list is not proof that a pairing left it: the sweep at the next launch looks again.
        guard let after = try? store.list() else { return }
        for p in before where !after.contains(where: { $0.keyId == p.keyId && $0.origin == p.origin && $0.id == p.id }) { clearKeys(p.keyId) }
    }

    /// Makes another stored relay the active one. Every pairing keeps its keys, share token and data store. False (and nothing changes)
    /// when `id` is not in the list.
    func activate(id: String) throws -> Bool {
        guard let store = store() else { throw RelayRuntimeError.noStore }
        return try store.setActive(id)
    }

    /// Run at launch: keys from the single-relay builds are deleted, and so are the keys of any pairing no stored profile owns (a
    /// removed or replaced relay, or a deletion that failed earlier). An unreadable relay list sweeps nothing.
    func sweepKeysAtLaunch() {
        guard sweeps else { return }
        clearLegacyKeys()
        guard let profiles = try? store()?.list() else { return }
        // Those builds held one relay and cleared the token when it changed, so with one relay in the list the token is that relay's.
        if profiles.count == 1 { adoptShareToken(profiles[0].keyId) }
        pruneKeys(Set(profiles.map(\.keyId)))
    }

    /// Removes the relay from the list, its notification keys and grant, and its own data store (and any other store no stored
    /// relay owns, while some relay is left).
    func remove(id: String) async throws {
        let profile = try store()?.list().first { $0.id == id }
        let own = profile?.dataStoreId
        try store()?.remove(id: id)
        if profile != nil { defaults.set(true, forKey: Self.removedKey) }
        if let profile { clearKeys(profile.keyId) }
        if let own, await !dataStores.remove(own) { pendingRemovals = pendingRemovals + [own] }
        _ = await sweepOrphans()
    }

    /// Clears the old default data store once, the first time a relay profile is the active one. Returns whether it ran.
    @discardableResult
    func clearDefaultStoreOnce(defaults: UserDefaults = .standard) async -> Bool {
        let key = "talos.relay.defaultStoreCleared"
        guard !defaults.bool(forKey: key) else { return false }
        defaults.set(true, forKey: key)
        await dataStores.clearDefault()
        return true
    }

    /// Removes every WebKit data store that no stored relay owns (a removed or replaced relay). An unreadable or missing list
    /// removes nothing. Returns how many stores could not be removed (a web view may still hold one; the next sweep tries again).
    @discardableResult
    func sweepOrphans() async -> Int {
        var failed = 0
        // Stores of removed relays that could not go the first time. They are known ids, so they are retried whatever the list says.
        var stillPending: [UUID] = []
        for id in pendingRemovals {
            if await !dataStores.remove(id) { stillPending.append(id) }
        }
        pendingRemovals = stillPending
        failed += stillPending.count
        // An empty list is not proof that no relay owns a store (an unreadable item reads empty too): only a non-empty one sweeps.
        guard sweeps, let store = store(), let owned = try? store.list().map(\.dataStoreId), !owned.isEmpty else { return failed }
        for id in RelayDataStores.orphans(existing: await dataStores.identifiers(), owned: owned) {
            if await !dataStores.remove(id) { failed += 1 }
        }
        return failed
    }
}

enum RelayRuntimeError: Error { case noStore }

/// What one web view controller holds for its relay: the guard built from the active origin and the trust object injected into
/// every guarded site. Made once per controller, so a profile change takes a new controller (and a new web view).
final class RelayContext {
    let active: ActiveRelay
    let guardian: BridgeGuard
    let trust: RelayTrust

    /// The page that continues pairing after a scan: `<origin>/enroll#<code>` (the code only ever lives in this URL's fragment).
    static func enrollURL(origin: URL, code: String) -> URL? {
        URL(string: "\(origin.absoluteString)/enroll#\(code)")
    }

    /// A paired relay starts `.unverified(.checking)`: it reaches `.pass` only when an attest passes. The one page that is no paired
    /// relay (a development build's compiled-in address, never in a release build) has no key to check and starts `.pass`.
    init?(active: ActiveRelay?) {
        guard let active, let guardian = BridgeGuard(relayURL: active.origin) else { return nil }
        self.active = active
        self.guardian = guardian
        if let profile = active.profile {
            self.trust = RelayTrust(.unverified(lastVerified: profile.lastVerifiedAt, reason: .checking), lastVerified: profile.lastVerifiedAt)
        } else {
            self.trust = RelayTrust(.pass, hasWindow: false)
        }
    }
}

/// Tells the pairing page that the owner pressed Connect on its code, so it starts without asking again (EnrollPage.tsx). The script
/// is run once in the page that just loaded, not installed as a user script: WebKit can only remove all of those, Capacitor's too.
enum ConnectFlag {
    /// For `page`, `<origin>/enroll#<code>`; nil for anything else. It does nothing unless the document it runs in is still that page.
    static func script(for page: URL) -> String? {
        guard page.scheme == "https", let host = page.host, page.path == "/enroll", let code = page.fragment,
              code.range(of: "^[0-7][0-9A-HJKMNP-TV-Z]{25}$", options: .regularExpression) != nil else { return nil }
        let port = page.port.flatMap { $0 == 443 ? nil : ":\($0)" } ?? ""
        guard let data = try? JSONEncoder().encode(["https://\(host)\(port)", code]),
              let values = String(data: data, encoding: .utf8) else { return nil }
        return """
            (function (v) {
              if (location.origin !== v[0] || location.pathname !== '/enroll' || location.hash !== '#' + v[1]) return
              window.talosConnect = v[1]
              window.dispatchEvent(new CustomEvent('talos:connect', { detail: v[1] }))
            })(\(values))
            """
    }
}
