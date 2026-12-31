import Capacitor
import Foundation
import TalosPushCore
import UIKit
import UserNotifications

extension Notification.Name {
    static let talosPushToken = Notification.Name("talos.push.token")
    static let talosPushFailed = Notification.Name("talos.push.failed")
}

/// The one place a delivered notification is removed; `pick` names which, from what PushCore decides.
private func removeDelivered(pick: @escaping ([UNNotification]) -> [String], then done: @escaping () -> Void) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
        let ids = pick(delivered)
        if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        done()
    }
}

/// The pairings on this phone and the key id of the one that is open (nil: none is).
struct PairedMacs: Sendable {
    var pairings: PushCore.Pairings?
    var openKeyId: String?
}

/// Notification categories, the notification-center delegate and the tap hand-off. Lives for the whole process: a tap that
/// launches the app arrives before any web page (or plugin instance) exists, so the last one waits here.
final class TalosPushCenter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = TalosPushCenter()
    /// Set by the plugin once the page can hear it.
    var deliver: (([String: Any]) -> Bool)?
    /// The thread the page is showing right now (or nil), set by the page through `setViewing`. Cleared when the page can no
    /// longer be showing it (`pageLeft`), so a stale one never silences a push.
    var viewingThread: String?
    /// The pairing of the page that named `viewingThread`: General has the same name on every Mac.
    var viewingKeyId: String?
    private var waiting: [String: Any]?
    /// The pairing the last tap came from. Only that pairing's page gets it (`takesTap`).
    private var tapFrom: String?
    private var choosing: UUID?
    /// The one-time tokens of Approve taps on high-risk card notifications (ApproveHandoff), in memory only.
    let approvals = ApproveHandoff()
    /// The last tap that went through to a page, and when. The page never says it acted on it, so a page that is replaced
    /// right after (`requeueRecentlyDelivered`) may have lost it.
    private var delivered: (event: [String: Any], at: Date)?
    /// The clock, so a test can say how long ago the tap went through.
    var now: () -> Date = Date.init
    private var backgroundObserver: NSObjectProtocol?

    override init() {
        super.init()
        // In the background the owner is not looking at any thread. The page names its thread again when it shows one.
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.pageLeft() }
    }

    deinit { backgroundObserver.map(NotificationCenter.default.removeObserver) }

    /// The page is out of sight, or a new document (or none) replaced it: no thread is on screen until the page says so again.
    func pageLeft() {
        viewingThread = nil
        viewingKeyId = nil
    }

    /// The pairings on this phone now. Tests replace it.
    var paired: () -> PairedMacs = TalosPushCenter.readPaired

    /// Read on the main thread, from any thread (the main thread never waits on a caller of this).
    private static func readPaired() -> PairedMacs {
        let read: () -> PairedMacs = {
            MainActor.assumeIsolated {
                let runtime = TalosBridgeViewController.runtime()
                return PairedMacs(pairings: runtime.pairings(), openKeyId: (try? runtime.store()?.active())?.keyId)
            }
        }
        return Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
    }

    /// Lets go of the phone's Apple registration unless a pairing other than `keyId` is left. iOS holds one registration for the whole
    /// app, so giving it back would also silence every other Mac. A list that cannot be read is no proof that none is left.
    func unregisterUnlessPaired(besides keyId: String?) {
        guard let pairings = paired().pairings, pairings.keyIds.allSatisfy({ $0 == keyId }) else { return }
        unregisterRemote()
    }

    /// Takes the opened words of one pairing off the lock screen and out of Notification Center (it left this phone).
    static func removeWords(ofKeyId keyId: String) {
        removeDelivered(pick: { words(ofKeyId: keyId, in: $0) }, then: {})
    }

    /// The notifications showing opened words, except those marked as another pairing's.
    static func words(ofKeyId keyId: String, in delivered: [UNNotification]) -> [String] {
        PushCore.identifiersShowingText(
            delivered: delivered.map { (identifier: $0.request.identifier, userInfo: $0.request.content.userInfo) }
                .filter { !PushCore.isMarkedForAnother(than: keyId, userInfo: $0.userInfo) })
    }

    /// Gives the phone's APNs registration back. Tests replace it.
    var unregisterRemote: () -> Void = { UIApplication.shared.unregisterForRemoteNotifications() }

    /// The app moved to another relay, or removed the one that was open: a tap or a thread from the old one means nothing to the new
    /// page. The phone stays registered with Apple while any Mac is paired, so the one that was left can still ask for an approval; the
    /// registration goes only when none is.
    func resetForRelaySwitch() {
        waiting = nil
        delivered = nil
        tapFrom = nil
        choosing = nil
        pageLeft()
        approvals.clear()
        unregisterUnlessPaired(besides: nil)
    }

    /// Capacitor would take the delegate when its bridge is built (after launch) unless `ios.handleApplicationNotifications`
    /// is false in capacitor.config.ts; with it off, this stays the delegate and taps reach `didReceive` (review R2). The
    /// plugin installs it again when it loads, in case a build ever turns that setting back on.
    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(PushCore.notificationCategories())
    }

    /// Hands the waiting tap to the page. It is kept until `deliver` says it went through: the gate refuses while the web
    /// view is not on the relay yet (a tap that launched the app), and the page's own `addListener` flushes again.
    func flush() {
        guard let deliver, let event = waiting else { return }
        if deliver(event) {
            waiting = nil
            delivered = (event, now())
        }
    }

    /// The web view is being replaced. A tap that went through to the old page within `window` seconds may never have been acted
    /// on, so the new page gets it again (a tap that landed on the right route twice only opens that route twice). Older taps were
    /// long since seen, and no tap that is still waiting is overwritten.
    func requeueRecentlyDelivered(within window: TimeInterval = 60) {
        let last = delivered
        delivered = nil
        guard let last, waiting == nil, now().timeIntervalSince(last.at) <= window else { return }
        waiting = last.event
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler finish: @escaping () -> Void) {
        // A notice or a request answers on a thread of its own, and iOS stops the app when it is told "done" anywhere but on the main one.
        let completionHandler: () -> Void = { DispatchQueue.main.async(execute: finish) }
        guard PushCore.isApproval(identifier: response.actionIdentifier) else {
            return handle(response, completionHandler: completionHandler)
        }
        // Settings may have changed since delivery, or the notification may predate the extension's preview check.
        center.getNotificationSettings { settings in
            DispatchQueue.main.async {
                let gate = PushCore.approvalGate(identifier: response.actionIdentifier, previews: settings.showPreviewsSetting)
                if gate == .proceed { return self.handle(response, completionHandler: completionHandler) }
                var macUnknown = false
                if let path = PushCore.navigatePath(response.notification.request.content.userInfo) {
                    // A choice can only open the card. The owner is told that the approval did not go through.
                    switch self.target(response.notification, self.paired()) {
                    case let .page(from): self.tapped(["action": "open", "navigate": path], from: from)
                    case .unknown: macUnknown = true
                    }
                }
                // a background Approve shows nothing by itself: without this the owner would think it was done (#445 R1-1)
                guard gate == .openInsteadAndNotify else {
                    return macUnknown ? TalosQuickAct.notify(PushCore.unknownMacNotice, done: completionHandler) : completionHandler()
                }
                TalosQuickAct.notify(PushCore.previewsHiddenNotice, done: completionHandler)
            }
        }
    }

    private func handle(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) {
        // Reply and a card's background Approve are done here in the background, with no web page: the page never hears them.
        if let quick = PushCore.quickAction(identifier: response.actionIdentifier) {
            return TalosQuickAct.handle(quick, response: response, done: completionHandler)
        }
        // A dismissed notification, and one with nowhere to go (Talos's own notices), ask nothing of any Mac.
        guard PushCore.actionName(
            identifier: response.actionIdentifier, defaultIdentifier: UNNotificationDefaultActionIdentifier,
            dismissIdentifier: UNNotificationDismissActionIdentifier) != nil,
            PushCore.navigatePath(response.notification.request.content.userInfo) != nil else { return completionHandler() }
        // Before any Approve token is made.
        let approving = PushCore.isApproval(identifier: response.actionIdentifier)
        guard case let .page(from) = target(response.notification, paired(), approving: approving) else {
            // The list is open and the card still waits: an Approve says that it was not done.
            guard approving else { return completionHandler() }
            return TalosQuickAct.notify(PushCore.unknownMacNotice, done: completionHandler)
        }
        defer { completionHandler() }
        // Only here, where iOS hands over a real tap, can an Approve on a TALOS_CARD notification get its one-time token
        // (ApproveHandoff); `shown` is what that notification displayed.
        let content = response.notification.request.content
        guard let event = PushCore.tapEvent(
            identifier: response.actionIdentifier, defaultIdentifier: UNNotificationDefaultActionIdentifier,
            dismissIdentifier: UNNotificationDismissActionIdentifier, category: content.categoryIdentifier,
            userInfo: content.userInfo,
            shown: RichPush.displayed(
                title: content.title, subtitle: content.subtitle, body: content.body, userInfo: content.userInfo,
                ownName: NativeKeyStore.macName(forKeyId:)),
            approvals: approvals) else { return }
        tapped(event, from: from)
    }

    private enum TapTarget { case page(String?), unknown }

    /// Open the marked Mac first. An older notification can continue only after an explicit choice, as Open.
    private func target(_ notification: UNNotification, _ now: PairedMacs, approving: Bool = false) -> TapTarget {
        let info = notification.request.content.userInfo
        let canRoute = !approving || PushCore.allowsApprovalHandoff(userInfo: info, paired: now.pairings)
        if canRoute, PushCore.isFrom(page: now.openKeyId, userInfo: info, paired: now.pairings) {
            return .page(now.openKeyId)
        }
        // Called on the main thread, like every handler here.
        return MainActor.assumeIsolated {
            if canRoute, let pairings = now.pairings,
               let keyId = PushCore.source(userInfo: info, paired: pairings), MacSwitcher.openMac(keyId: keyId) {
                return .page(keyId)
            }
            waiting = nil
            delivered = nil
            choosing = nil
            if let path = PushCore.pathAfterChoice(info) {
                let choice = UUID()
                choosing = choice
                MacSwitcher.presentFromRoot { [weak self] mac in
                    // Recheck the pairing after the sheet closes. A switch resets taps, so queue this one afterwards.
                    guard let self, self.choosing == choice, MacSwitcher.openMac(keyId: mac.keyId) else { return }
                    self.tapped(["action": "open", "navigate": path], from: mac.keyId)
                }
            } else {
                MacSwitcher.presentFromRoot()
            }
            return .unknown
        }
    }

    /// A tap on a notification (or one of its buttons): kept until a page of the Mac it came from (`from`) takes it.
    func tapped(_ event: [String: String], from keyId: String? = nil) {
        choosing = nil
        waiting = event
        tapFrom = keyId
        flush()
    }

    /// Whether the page of this pairing may have the waiting tap: after a scan is saved, the old Mac's page is on screen until Done.
    func takesTap(pageKeyId: String?) -> Bool { tapFrom == nil || tapFrom == pageKeyId }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        // The owner is looking at the thread this is about, on the Mac it is from: the reply is already on screen, so no banner or sound.
        let info = notification.request.content.userInfo
        if let viewingThread, PushCore.suppressInForeground(info, viewing: viewingThread),
           PushCore.concerns(page: viewingKeyId, tag: "thread:" + viewingThread, userInfo: info, paired: paired().pairings) {
            return completionHandler([])
        }
        completionHandler([.banner, .list, .sound, .badge])
    }
}

/// `TalosPush` (IOS-SPEC WP-I5). It asks iOS for notification permission and a device token and reports taps. It never
/// talks to the relay and is never told its address: the page signs the token and sends it. Calls run only while the web
/// view is on the relay origin (`TalosPluginGate`).
///   getStatus()            -> { permission: 'granted' | 'denied' | 'prompt', capable: Bool }
///   register({prompt})     -> { token, env, mark? }   rejects: denied | prompt | unavailable | timeout
///   setViewing({thread})   thread = the key Apple's pushes carry for it (General/Inbox id, or the relay's opaque ref), or null
///   nativeKeys()           -> { enc_pub, act_pub }  makes this relay's notification keys the first time (public halves only ever leave)
///   storeGrant({grant})    keeps the device-key-signed grant, only if it names this relay's keys; rejects otherwise
///   clearGrant()           Turn off / sign out: deletes this relay's grant, certificate and private keys (other relays' are kept)
///   actDeviceKey()         -> { act_pub, cert_osig? } or {}  makes this relay's Secure Enclave key the first time
///   storeActCert({cert})   keeps the device-key-signed certificate, only if it names that key and the grant's device
/// The keys are per pairing, named by the key id of the profile the calling page's web view was built from (never by a value the page sends).
///   clearDelivered({tags}) removes delivered notifications whose thread-id is one of tags (`thread:<key>`, `card:<id>`)
///   event "action"         -> { action: 'open' | 'approve', navigate: '/in/app/path', approve?: one-time token }
///   claimApprove({nonce, card}) -> { shown } once for a token this app made for that card's Approve tap, else {}
@objc(TalosPushPlugin)
public class TalosPushPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TalosPushPlugin"
    public let jsName = "TalosPush"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "register", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unregister", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBadge", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setViewing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearDelivered", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "nativeKeys", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeGrant", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearGrant", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "actDeviceKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "storeActCert", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "claimApprove", returnType: CAPPluginReturnPromise),
    ]

    private var waiting: [CAPPluginCall] = []
    /// The 10 s guard of the request in flight. Cancelled the moment it is answered, so a stale one can never reject a newer
    /// request (review L8).
    private var timeoutGuard: DispatchWorkItem?
    private var observers: [NSObjectProtocol] = []
    private static let timeout: TimeInterval = 10

    public override func load() {
        TalosPushCenter.shared.install()
        TalosPushCenter.shared.deliver = { [weak self] event in
            guard let self, TalosPluginGate.allows(self.bridge),
                  TalosPushCenter.shared.takesTap(pageKeyId: TalosPluginGate.keyId(self.bridge)) else { return false }
            self.notifyListeners("action", data: event, retainUntilConsumed: true)
            return true
        }
        TalosPushCenter.shared.flush()
        observers.append(NotificationCenter.default.addObserver(forName: .talosPushToken, object: nil, queue: .main) { [weak self] n in
            guard let self, let token = n.object as? String else { return }
            var answer = ["token": token, "env": PushCore.environment(provisioningProfile: Self.provisioningProfile)]
            if let keyId = TalosPluginGate.keyId(self.bridge) { answer["mark"] = PushCore.routeMark(forKeyId: keyId) }
            self.finish { $0.resolve(answer) }
        })
        observers.append(NotificationCenter.default.addObserver(forName: .talosPushFailed, object: nil, queue: .main) { [weak self] n in
            let code = (n.object as? String) ?? "failed"
            self?.finish { $0.reject(code, code) }
        })
    }

    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    /// The profile this build was installed with (development builds and ad hoc carry one; App Store installs do not).
    private static var provisioningProfile: Data? {
        Bundle.main.path(forResource: "embedded", ofType: "mobileprovision").flatMap { FileManager.default.contents(atPath: $0) }
    }

    /// The page just asked to hear taps: if one is waiting (it launched the app), now is when it can go through.
    @objc public override func addListener(_ call: CAPPluginCall) {
        super.addListener(call)
        TalosPushCenter.shared.flush()
    }

    private func finish(_ f: (CAPPluginCall) -> Void) {
        timeoutGuard?.cancel()
        timeoutGuard = nil
        let calls = waiting
        waiting = []
        calls.forEach(f)
    }

    private func permission(_ s: UNNotificationSettings) -> String {
        switch s.authorizationStatus {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .denied: return "denied"
        default: return "prompt"
        }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        // `capable` is false for a build signed without the push capability, so the page can say "Needs setup" up front.
        let capable = PushCore.hasPushEntitlement(provisioningProfile: Self.provisioningProfile)
        UNUserNotificationCenter.current().getNotificationSettings { s in
            call.resolve(["permission": self.permission(s), "capable": capable])
        }
    }

    @objc func register(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        // Only an explicit `prompt: true` (the page sends it from a tap) may show the iOS permission dialog.
        let mayPrompt = call.getBool("prompt") ?? false
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            switch self.permission(settings) {
            case "denied": call.reject("denied", "denied")
            case "granted": self.ask(call)
            default:
                guard mayPrompt else { return call.reject("prompt", "prompt") }
                center.requestAuthorization(options: [.alert, .badge, .sound]) { granted, _ in
                    granted ? self.ask(call) : call.reject("denied", "denied")
                }
            }
        }
    }

    /// Asks iOS for a token and waits for AppDelegate's callback (or the timeout). Several calls share one request.
    private func ask(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.waiting.append(call)
            if self.waiting.count == 1 {
                UIApplication.shared.registerForRemoteNotifications()
                let guardItem = DispatchWorkItem { [weak self] in
                    self?.finish { $0.reject("timeout", "timeout") }
                }
                self.timeoutGuard = guardItem
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.timeout, execute: guardItem)
            }
        }
    }

    @objc func unregister(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        // This page's relay has already forgotten the phone. Other paired Macs may still need to reach it.
        let keyId = TalosPluginGate.keyId(bridge)
        DispatchQueue.main.async {
            TalosPushCenter.shared.unregisterUnlessPaired(besides: keyId)
            call.resolve()
        }
    }

    @objc func setBadge(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        let count = max(0, min(call.getInt("count") ?? 0, 99_999))
        UNUserNotificationCenter.current().setBadgeCount(count) { _ in call.resolve() }
    }

    @objc func setViewing(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        let thread = call.getString("thread")
        let keyId = TalosPluginGate.keyId(bridge)
        // On the main queue, where the notification checks and `pageLeft` read and write it.
        DispatchQueue.main.async {
            TalosPushCenter.shared.viewingThread = thread
            TalosPushCenter.shared.viewingKeyId = keyId
            call.resolve()
        }
    }

    /// The thread (or card) was read: take its notifications off the lock screen and out of Notification Center. Matches on
    /// the push's `thread-id`, and only on this page's own Mac, so it can remove nothing else this app has delivered.
    @objc func clearDelivered(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        let tags = (call.getArray("tags") ?? []).compactMap { $0 as? String }
        let pending = call.getArray("pendingCards") as? [String]
        let before = Date()
        let keyId = TalosPluginGate.keyId(bridge)
        let pairings = TalosPushCenter.shared.paired().pairings
        removeDelivered(
            pick: { delivered in
                PushCore.identifiersToClear(
                    delivered: delivered.filter {
                        // Only a named tag may match an unmarked notification with several Macs paired.
                        if pending != nil {
                            return $0.date <= before && PushCore.isFrom(
                                page: keyId, userInfo: $0.request.content.userInfo, paired: pairings)
                        }
                        return PushCore.concerns(
                            page: keyId, tag: $0.request.content.threadIdentifier, userInfo: $0.request.content.userInfo,
                            paired: pairings)
                    }.map { (identifier: $0.request.identifier, threadIdentifier: $0.request.content.threadIdentifier) },
                    tags: tags, pendingCards: pending)
            },
            then: { call.resolve() })
    }

    @objc func nativeKeys(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let keyId = TalosPluginGate.keyId(bridge) else { return call.reject("no relay", "no relay") }
        do {
            let keys = try NativeKeyStore.ensureKeys(keyId: keyId)
            call.resolve(["enc_pub": keys.encPub, "act_pub": keys.actPub])
        } catch {
            call.reject("keychain", "keychain")
        }
    }

    @objc func storeGrant(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let keyId = TalosPluginGate.keyId(bridge) else { return call.reject("no relay", "no relay") }
        guard let grant = call.getString("grant"), grant.utf8.count <= 2048 else { return call.reject("invalid", "invalid") }
        do {
            try NativeKeyStore.saveGrant(grant, keyId: keyId) ? call.resolve() : call.reject("invalid", "invalid")
        } catch {
            call.reject("keychain", "keychain")
        }
    }

    /// The public half of this relay's act-device key, made in the Secure Enclave the first time, and the signature of the
    /// stored certificate for it, when there is one (`RichPush.actKeyAnswer`). An empty answer on a phone with no Enclave.
    @objc func actDeviceKey(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let keyId = TalosPluginGate.keyId(bridge) else { return call.reject("no relay", "no relay") }
        do {
            guard let key = try NativeKeyStore.ensureEnclaveKey(keyId: keyId) else { return call.resolve([:]) }
            let pub = Base64URL.encode(key.publicKey.x963Representation)
            call.resolve(RichPush.actKeyAnswer(
                actPub: pub, certJson: NativeKeyStore.actCert(keyId: keyId),
                deviceId: NativeKeyStore.grant(keyId: keyId).flatMap(RichPush.grantInfo)?.deviceId))
        } catch {
            call.reject("keychain", "keychain")
        }
    }

    @objc func storeActCert(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let keyId = TalosPluginGate.keyId(bridge) else { return call.reject("no relay", "no relay") }
        guard let cert = call.getString("cert"), cert.utf8.count <= 2048 else { return call.reject("invalid", "invalid") }
        do {
            try NativeKeyStore.saveActCert(cert, keyId: keyId) ? call.resolve() : call.reject("invalid", "invalid")
        } catch {
            call.reject("keychain", "keychain")
        }
    }

    /// The page spends the token an Approve tap brought (ApproveHandoff.claim) before it signs anything. It gets back the hash
    /// of what the notification displayed, once; an unknown, used, lapsed or other card's token gets an empty answer.
    @objc func claimApprove(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let nonce = call.getString("nonce"), nonce.utf8.count <= 64,
              let card = call.getString("card"), card.utf8.count <= 64 else { return call.reject("invalid", "invalid") }
        DispatchQueue.main.async {
            if let shown = TalosPushCenter.shared.approvals.claim(nonce: nonce, cardId: card) {
                call.resolve(["shown": shown])
            } else {
                call.resolve([:])
            }
        }
    }

    @objc func clearGrant(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let keyId = TalosPluginGate.keyId(bridge) else { return call.reject("no relay", "no relay") }
        NativeKeyStore.clearAll(keyId: keyId)
        // The words already on the lock screen and in Notification Center go with the keys: only notifications the extension
        // marked as showing text (a fixed phrase is left alone, and so are another Mac's words).
        removeDelivered(
            pick: { delivered in
                PushCore.identifiersShowingText(
                    delivered: delivered.map { (identifier: $0.request.identifier, userInfo: $0.request.content.userInfo) }
                        .filter { !PushCore.isMarkedForAnother(than: keyId, userInfo: $0.userInfo) })
            },
            then: { call.resolve() })
    }
}
