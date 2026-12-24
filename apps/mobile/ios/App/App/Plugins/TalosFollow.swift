import ActivityKit
import Capacitor
import Foundation
import TalosPushCore
import TalosRelayCore
import UIKit

/// The phone's half of the Lock Screen box (#1713; docs/IOS-PUSH.md "Lock Screen box"). iOS hands this process two kinds of token: the
/// push-to-start token (the relay starts a box with it while Talos is closed) and, for each box that is showing, the token the relay
/// updates it by. The page signs them with the device key and gives them to the relay; this class only watches for them and ends the
/// box when the owner turns it off. It never talks to the relay and holds no key. iOS 17.2 or newer; older phones say "unsupported".
@available(iOS 17.2, *)
final class FollowActivityCenter {
    static let shared = FollowActivityCenter()
    /// Hands one event to the page; false when no page can hear it yet. Set by the plugin.
    var deliver: (([String: Any]) -> Bool)?
    /// Per-box watchers.
    private var tasks: [Task<Void, Never>] = []
    /// The two listeners. Boxes are watched whether or not the switch is on (another Mac's relay may still start one, and it ends at once);
    /// only the start-token listener follows the switch.
    private var boxListener: Task<Void, Never>?
    private var startListener: Task<Void, Never>?
    private var observing = false
    private var watching = Set<String>()
    /// The latest of each kind and Mac (by mark), kept until the page of THAT Mac takes it (a box started while it was not open); another
    /// Mac's page never gets it. The start token (the phone's own) is kept for every page.
    private var kept: [String: [String: Any]] = [:]
    private let lock = NSLock()

    static let prefKey = "talos.follow.enabled"
    /// OFF unless the owner turned it on (the trial build, 2026-12-23: the box waits until the four checks of the ticket plan have passed).
    static var wanted: Bool { UserDefaults.standard.object(forKey: prefKey) as? Bool ?? false }

    /// A fixed entry the app writes once, while it is on screen (the phone is certainly unlocked then). Before the first unlock after a
    /// restart the settings cannot be read: every setting then looks empty, the marks look missing and the switch looks off. Whoever sees
    /// this entry missing must not end a box or forget anything. (`isProtectedDataAvailable` is no help: it is also false on an ordinary
    /// locked phone, where the settings are readable.)
    private static let readableKey = "talos.follow.readable"
    static var settingsReadable: Bool { UserDefaults.standard.string(forKey: readableKey) == "1" }
    static func markSettingsReadable() {
        if !settingsReadable { UserDefaults.standard.set("1", forKey: readableKey) }
    }

    /// True while the app is in the background (read on the main thread, which UIKit asks for).
    static var inBackground: Bool {
        if Thread.isMainThread { return UIApplication.shared.applicationState == .background }
        return DispatchQueue.main.sync { UIApplication.shared.applicationState == .background }
    }

    /// `sandbox` or `production`, as the start push must be addressed (from the signing profile of this build).
    static var environment: String {
        PushCore.environment(provisioningProfile: Bundle.main.path(forResource: "embedded", ofType: "mobileprovision").flatMap { FileManager.default.contents(atPath: $0) })
    }

    static var supported: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    /// At launch and when the switch turns on: begin listening. Calling it again does nothing. The box listener runs even with the switch off, so
    /// a box another relay starts anyway is ended at once; the start-token listener runs only while the switch is on.
    func begin() {
        if !observing {
            observing = true
            // After a restart the app can wake before the first unlock: it then does nothing, and starts again when the phone unlocks. What
            // waited for a better moment is sent at an unlock and at every opening of the app.
            let center = NotificationCenter.default
            center.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: nil) { [weak self] _ in
                self?.begin()
                FollowBoxPoster.shared.drain()
            }
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { [weak self] _ in
                // a "wake" that was really the owner opening the app is taken back
                FollowVault.update { $0.outbox.settleWake(now: Date()) }
                self?.begin()
                FollowBoxPoster.shared.drain()
            }
        }
        guard Self.settingsReadable else { return }
        if boxListener == nil {
            boxListener = Task { [weak self] in
                for await activity in Activity<TalosFollowAttributes>.activityUpdates { self?.watch(activity) }
            }
            // Boxes found now: per mark only the newest stays (two boxes of one Mac would otherwise end each other), and an entry for a box
            // that ended while the app was not running is dropped unless it still has something to tell.
            let showing = Activity<TalosFollowAttributes>.activities
            FollowVault.update { $0.outbox.forget(notIn: Set(showing.map(\.id))) }
            var newest: [String: Activity<TalosFollowAttributes>] = [:]
            var older: [Activity<TalosFollowAttributes>] = []
            for activity in showing {
                guard let mark = activity.attributes.mark else { watch(activity); continue }  // no mark: nobody's, watch() ends it
                if let have = newest[mark] {
                    if (activity.content.staleDate ?? .distantPast) > (have.content.staleDate ?? .distantPast) {
                        older.append(have)
                        newest[mark] = activity
                    } else {
                        older.append(activity)
                    }
                } else {
                    newest[mark] = activity
                }
            }
            for activity in older { Task { await activity.end(nil, dismissalPolicy: .immediate) } }
            for activity in newest.values { watch(activity) }
        }
        // what could not be sent before (no signal, the app ended in between) is sent now
        FollowBoxPoster.shared.drain()
        guard startListener == nil, Self.wanted else { return }
        // iOS may not repeat the token it already gave (and the app may just have started): what was kept on this phone, then what iOS
        // holds now, then whatever comes.
        if let kept = FollowVault.load()?.start { emit(["kind": "start", "token": kept]) }
        if let data = Activity<TalosFollowAttributes>.pushToStartToken { emit(["kind": "start", "token": PushCore.hex(data)]) }
        startListener = Task { [weak self] in
            for await data in Activity<TalosFollowAttributes>.pushToStartTokenUpdates {
                // the mark is added by the plugin, from the pairing of the page it delivers to
                self?.emit(["kind": "start", "token": PushCore.hex(data)])
            }
        }
    }

    /// One line for the trial build, shown nowhere: when the app was last woken for a box and whether the token got through. Plain words.
    static func trialLine() -> String {
        let outbox = FollowVault.load()?.outbox ?? FollowOutbox()
        let f = DateFormatter()
        f.dateStyle = .none
        f.timeStyle = .short
        return outbox.trialLine(time: { f.string(from: $0) })
    }

    /// What a tap on the box means: the top row of the newest box that carries a mark this phone made, as the in-app path for its opaque
    /// reference. Read from the app's own boxes, never from anything the tap brings.
    static func tapTarget() -> (mark: String, path: String)? {
        let marks = FollowMarks(store: UserDefaultsMarkStore())
        for activity in Activity<TalosFollowAttributes>.activities {
            guard let mark = activity.attributes.mark, marks.keyId(forMark: mark) != nil,
                  let ref = activity.content.state.rows.first?.r, let path = FollowCore.path(forRef: ref) else { continue }
            return (mark, path)
        }
        return nil
    }

    /// How many boxes with a mark this phone made are showing (one per Mac).
    static func knownBoxCount() -> Int {
        let marks = FollowMarks(store: UserDefaultsMarkStore())
        return Activity<TalosFollowAttributes>.activities.filter { $0.attributes.mark.flatMap { marks.keyId(forMark: $0) } != nil }.count
    }

    /// Ends every box that carries this mark, now, and drops the tokens and notes kept for it.
    func end(mark: String) async {
        lock.lock()
        kept = kept.filter { ($0.value["mark"] as? String) != mark }
        lock.unlock()
        FollowVault.update { $0.outbox.drop(mark: mark) }
        for activity in Activity<TalosFollowAttributes>.activities where activity.attributes.mark == mark {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    /// Switch off: stop asking for start tokens, end every box now and forget what was kept. Boxes are still watched (see `begin`).
    func stop() async {
        startListener?.cancel()
        startListener = nil
        FollowVault.update { $0.outbox.dropBoxes() }
        forgetAll()
        for activity in Activity<TalosFollowAttributes>.activities {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func forgetAll() {
        lock.lock()
        let old = tasks
        tasks = []
        watching = []
        // The start token stays: the relay forgets it on Off, and iOS often does not repeat a token, so On needs this one again.
        kept = kept.filter { ($0.value["kind"] as? String) == "start" }
        lock.unlock()
        old.forEach { $0.cancel() }
    }

    /// One box at a time per pairing: a newer box (a second start push) ends that pairing's older ones, and each box's token is reported once it exists.
    private func watch(_ activity: Activity<TalosFollowAttributes>) {
        // Before the first unlock after a restart nothing can be read: no box is judged, ended or tracked until the phone is unlocked.
        guard Self.settingsReadable else { return }
        // A box with no mark, or a mark this phone never made or has deleted (its server was removed but the relay still holds the token), is
        // nobody's: it is ended at once instead of staying on the Lock Screen as "A thread". The switch being off ends every box too.
        guard let mark = activity.attributes.mark, FollowMarks(store: UserDefaultsMarkStore()).keyId(forMark: mark) != nil, Self.wanted else {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
            return
        }
        lock.lock()
        let fresh = watching.insert(activity.id).inserted
        lock.unlock()
        guard fresh else { return }
        // The app was woken for this box. With a ticket (a server that knows the plan) the app tells the server the box's token itself.
        let id = activity.id
        // "Woken" only when iOS started the app in the background for it: a box found while the owner opens the app is no wake.
        let woken = Self.inBackground
        FollowVault.update { $0.outbox.boxSeen(id: id, mark: mark, ticket: activity.attributes.ticket, env: Self.environment, woken: woken, now: Date()) }
        Task {
            for other in Activity<TalosFollowAttributes>.activities where other.id != activity.id && other.attributes.mark == mark {
                await other.end(nil, dismissalPolicy: .immediate)
            }
        }
        let held = HeldToken()
        let tokenTask = Task { [weak self] in
            for await data in activity.pushTokenUpdates {
                let hex = PushCore.hex(data)
                held.set(hex)
                FollowVault.update { $0.outbox.token(id: id, hex: hex) }
                FollowBoxPoster.shared.drain()
                self?.emit(["kind": "activity", "token": hex, "mark": mark])
            }
        }
        let endTask = Task { [weak self] in
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                // The note says WHICH box ended, by its token: the relay clears only that one, so an older box ending cannot take a newer one's.
                let token = held.get() ?? activity.pushToken.map(PushCore.hex)
                FollowVault.update { $0.outbox.ended(id: id, hex: token) }
                FollowBoxPoster.shared.drain()
                if let token { self?.emit(["kind": "ended", "token": token, "mark": mark]) }
                return
            }
        }
        // the lock is held only around the array, never around iOS or a wait
        lock.lock()
        tasks.append(contentsOf: [tokenTask, endTask])
        lock.unlock()
    }

    private func emit(_ event: [String: Any]) {
        guard let kind = event["kind"] as? String else { return }
        lock.lock()
        kept[kind + "|" + ((event["mark"] as? String) ?? "")] = event
        lock.unlock()
        // The phone's own start token also goes to the vault: after an app restart iOS may not hand it over again.
        if kind == "start", let token = event["token"] as? String { FollowVault.update { $0.start = token } }
        flush()
    }

    /// Gives the page what was kept, oldest kind first: a start token, the box's token, then an ended note. The plugin refuses an event
    /// whose mark is not its page's Mac's, and that one stays kept until its Mac is open.
    func flush() {
        lock.lock()
        let order = ["start": 0, "activity": 1, "ended": 2]
        let pending = kept.sorted { (order[$0.value["kind"] as? String ?? ""] ?? 3, $0.key) < (order[$1.value["kind"] as? String ?? ""] ?? 3, $1.key) }
        lock.unlock()
        for (key, event) in pending where deliver?(event) == true {
            // The start token stays: every page load and every pairing is given the latest one (iOS repeats it only when it changes).
            lock.lock()
            if let kind = event["kind"] as? String, kind != "start", (kept[key]?["token"] as? String) == (event["token"] as? String) { kept[key] = nil }
            lock.unlock()
        }
    }
}

/// The latest box token of one activity, readable from the task that sees it end.
private final class HeldToken {
    private let lock = NSLock()
    private var token: String?
    func set(_ t: String) { lock.lock(); token = t; lock.unlock() }
    func get() -> String? { lock.lock(); defer { lock.unlock() }; return token }
}

/// A pairing leaves (sign-out, its server removed): its boxes end at once and its mark is deleted.
@available(iOS 17.2, *)
enum FollowCleanup {
    static func forget(keyId: String) async {
        let marks = FollowMarks(store: UserDefaultsMarkStore())
        if let mark = marks.peek(forKeyId: keyId) {
            marks.forget(keyId: keyId)
            await FollowActivityCenter.shared.end(mark: mark)
        }
        // The last Mac is gone: the start token and everything waiting go with it.
        if let profiles = try? NativeKeyStore.relayStore()?.list(), profiles.allSatisfy({ $0.keyId == keyId }) { FollowVault.clear() }
    }

    /// Every pairing not in `kept`.
    static func forgetAll(exceptKeyIds kept: Set<String>) async {
        for keyId in FollowMarks(store: UserDefaultsMarkStore()).keyIds() where !kept.contains(keyId) { await forget(keyId: keyId) }
    }
}

/// `TalosFollow` (#1713). Calls run only while the web view is on the relay origin (`TalosPluginGate`).
///   getStatus()     -> { supported: Bool, enabled: Bool, env }   supported = iOS 17.2+ and Live Activities allowed for Talos
///   clear()         sign-out: this pairing's box ends at once and its mark is deleted
///   setEnabled({enabled}) the owner's switch, kept on this phone; off also ends the box that is showing
///   event "token"   -> { kind: 'start' | 'activity' | 'ended', token?: hex, mark, env }   mark = this pairing's opaque mark (FollowMarks)
@objc(TalosFollowPlugin)
public class TalosFollowPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TalosFollowPlugin"
    public let jsName = "TalosFollow"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
    ]

    public override func load() {
        guard #available(iOS 17.2, *) else { return }
        // The page is on screen, so the phone is unlocked: the settings are readable and the fixed entry can be written.
        FollowActivityCenter.markSettingsReadable()
        FollowActivityCenter.shared.deliver = { [weak self] event in
            guard let self, TalosPluginGate.allows(self.bridge) else { return false }
            guard let keyId = TalosPluginGate.keyId(self.bridge) else { return false }
            let mine = FollowMarks(store: UserDefaultsMarkStore()).mark(forKeyId: keyId)
            var out = event
            if out["kind"] as? String == "start" {
                // a start token is the phone's own, so it carries the mark of the pairing this page is on
                out["mark"] = mine
            } else if out["mark"] as? String != mine {
                // another Mac's box: kept until that Mac's page is open, never given to this one
                return false
            }
            out["env"] = FollowActivityCenter.environment
            self.notifyListeners("token", data: out, retainUntilConsumed: true)
            return true
        }
        FollowActivityCenter.shared.begin()
        FollowActivityCenter.shared.flush()
    }

    @objc public override func addListener(_ call: CAPPluginCall) {
        super.addListener(call)
        if #available(iOS 17.2, *) { FollowActivityCenter.shared.flush() }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard #available(iOS 17.2, *) else { return call.resolve(["supported": false, "enabled": false]) }
        call.resolve([
            "supported": FollowActivityCenter.supported, "enabled": FollowActivityCenter.wanted, "trial": FollowActivityCenter.trialLine(),
        ])
    }

    /// Sign-out: this pairing's boxes end now and its mark is deleted.
    @objc func clear(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard #available(iOS 17.2, *), let keyId = TalosPluginGate.keyId(bridge) else { return call.resolve() }
        Task {
            await FollowCleanup.forget(keyId: keyId)
            call.resolve()
        }
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard #available(iOS 17.2, *) else { return call.reject("unsupported", "unsupported") }
        let on = call.getBool("enabled") ?? true
        UserDefaults.standard.set(on, forKey: FollowActivityCenter.prefKey)
        if on {
            FollowActivityCenter.shared.begin()
            call.resolve()
        } else {
            Task {
                await FollowActivityCenter.shared.stop()
                call.resolve()
            }
        }
    }
}
