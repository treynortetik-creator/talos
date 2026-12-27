import CryptoKit
import Foundation
import TalosPushCore
import TalosRelayCore
import UserNotifications
import WidgetKit

/// Opens the seal the relay added to an iPhone push and shows the words inside it. Apple delivers the fixed phrase and the
/// sealed bytes and cannot read the words; the relay can, because it builds the seal from the plain text. On this phone the
/// key that opens the seal is in a Keychain group the app and the other extensions that list it can reach; the words exist in
/// the clear only inside this process and on the screen. Each paired relay has its own key: the seal opens only with the key of
/// the relay that made it, and only a push from the relay the app is on gets buttons that sign. Any failure at all (no grant,
/// no key, a wrong seal, the time limit) delivers the fixed phrase Apple sent, with no button that signs and none of the
/// relay's button data.
final class NotificationService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var pendingHandler: ((UNNotificationContent) -> Void)?
    /// Reading this claims the completion for either delivery or expiry, whichever happens first.
    private var handler: ((UNNotificationContent) -> Void)? {
        lock.lock()
        defer { pendingHandler = nil; lock.unlock() }
        return pendingHandler
    }
    /// What is delivered if the seal cannot be opened in time: the push with no button data and no button that signs.
    private var plain: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let inbound = RichPush.Delivery(
            title: request.content.title, subtitle: request.content.subtitle, body: request.content.body,
            category: request.content.categoryIdentifier, userInfo: request.content.userInfo)
        let plain = Self.content(RichPush.deliver(inbound, opened: nil), from: request.content)
        plain.categoryIdentifier = PushCore.reviewCategory(for: plain.categoryIdentifier)
        lock.lock()
        pendingHandler = contentHandler
        self.plain = plain
        lock.unlock()
        // The relay list is read once and used for both questions: which key opens this push, and which relay is active.
        let store = NativeKeyStore.relayStore()
        let opened = Self.open(request.content.userInfo, store: store)
        let activeKeyId = NativeKeyStore.activeKeyId(store: store)
        let macs = (try? store?.list()) ?? []
        deliver(
            opened.map {
                Self.content(
                    RichPush.deliver(
                        inbound, opened: $0.content, keyId: $0.keyId, sealKey: $0.key, activeKeyId: activeKeyId,
                        actCert: NativeKeyStore.holdsActCert(keyId: $0.keyId),
                        macName: MacNames.shown(forKeyId: $0.keyId, in: macs)),
                    from: request.content)
            } ?? plain)
        // something happened: the widgets on the Home Screen look again (they ask the server themselves; nothing of this push goes to them)
        WidgetCenter.shared.reloadAllTimelines()
    }

    private func deliver(_ delivered: UNMutableNotificationContent) {
        let reviewCategory = PushCore.reviewCategory(for: delivered.categoryIdentifier)
        guard reviewCategory != delivered.categoryIdentifier else {
            handler?(delivered)
            return
        }
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            if !PushCore.canApprove(previews: settings.showPreviewsSetting) {
                delivered.categoryIdentifier = reviewCategory
            }
            self.handler?(delivered)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        if let handler, let plain { handler(plain) }
    }

    /// The seal's words, the pairing whose key opened it and that key, or nil for anything that is not a seal made for this phone
    /// (no grant, no key, a wrong seal). Each stored pairing's own key is tried (the active one first); the pairing whose key opens
    /// it is the push's relay. A push from a relay the phone no longer holds keys for stays closed.
    static func open(_ info: [AnyHashable: Any], store: RelayStore?) -> (keyId: String, key: P256.KeyAgreement.PrivateKey, content: RichContent)? {
        guard let talos = info["talos"] as? [String: Any], let kind = talos["kind"] as? String,
              let envelope = talos["enc"] as? [String: Any]
        else { return nil }
        return RichPush.open(envelope: envelope, candidates: NativeKeyStore.sealCandidates(store: store), kind: kind, cardId: talos["card_id"] as? String)
    }

    static func content(_ d: RichPush.Delivery, from c: UNNotificationContent) -> UNMutableNotificationContent {
        let out = (c.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        out.title = d.title
        out.subtitle = d.subtitle
        out.body = d.body
        out.categoryIdentifier = d.category
        out.userInfo = d.userInfo
        return out
    }
}
