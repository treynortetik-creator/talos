import UIKit
import Capacitor
import TalosPushCore
import WidgetKit

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    /// What a relay switch clears (a share token that names no pairing). Tests replace it.
    var clearRelayBoundState: () -> Void = RelayRuntime.clearRelayBoundNativeState

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = TalosBridgeViewController()
        window?.makeKeyAndVisible()

        if openFollowLink(connectionOptions.urlContexts) { return }
        if openFollowTap(connectionOptions.userActivities) { return }
        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
        // After this turn, when the window is on screen and can present.
        if let item = connectionOptions.shortcutItem { DispatchQueue.main.async { Self.open(item) } }
    }

    // MARK: "Your Macs" on the app icon

    private static let macsItem = "app.talos.macs"

    /// A long press on the app icon opens the list of Macs, whatever the page shows or says: no page can take this way out from the owner.
    /// Only with more than one Mac; set on leaving the app, which is before the icon can be pressed.
    func sceneWillResignActive(_ scene: UIScene) {
        let item = UIApplicationShortcutItem(
            type: Self.macsItem, localizedTitle: "Your Macs", localizedSubtitle: nil,
            icon: UIApplicationShortcutIcon(systemImageName: "desktopcomputer"), userInfo: nil)
        UIApplication.shared.shortcutItems = TalosBridgeViewController.hasSeveralMacs ? [item] : nil
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
        completionHandler(Self.open(shortcutItem))
    }

    @discardableResult
    private static func open(_ item: UIApplicationShortcutItem) -> Bool {
        guard item.type == macsItem, TalosBridgeViewController.hasSeveralMacs else { return false }
        MacSwitcher.presentFromRoot()
        return true
    }

    private var lastFollowLinkAt: Date?

    /// A tap on the box as the widget's own address (`talos-follow://open/<mark>/<row ref>`; not registered, the system hands it to the app
    /// that contains the widget). It is text from outside: only exactly that form with a mark this phone made opens that Mac, then the row's
    /// thread; any other address of the scheme shows the list. It only opens, it approves nothing. Other schemes go on to Capacitor.
    /// iOS may call twice for one tap: the second finds the Mac already open and the thread is asked for again, which does no harm.
    private func openFollowLink(_ contexts: Set<UIOpenURLContext>) -> Bool {
        guard contexts.contains(where: { $0.url.scheme == FollowCore.linkScheme }) else { return false }
        lastFollowLinkAt = Date()
        // the widget Talos on the Home Screen names the pairing itself: only one this phone holds opens, then the thread
        if let home = contexts.lazy.compactMap({ FollowCore.parse(homeLink: $0.url) }).first {
            MainActor.assumeIsolated {
                guard MacSwitcher.openMac(keyId: home.keyId) else { return MacSwitcher.presentFromRoot() }
                if let path = home.ref.flatMap(FollowCore.path(forRef:)) {
                    TalosPushCenter.shared.tapped(["action": "open", "navigate": path], from: home.keyId)
                }
            }
            return true
        }
        MainActor.assumeIsolated {
            let tap = contexts.lazy.compactMap { FollowCore.parse(link: $0.url) }.first
            if let tap, let keyId = FollowMarks(store: UserDefaultsMarkStore()).keyId(forMark: tap.mark), MacSwitcher.openMac(keyId: keyId) {
                if let ref = tap.ref, let path = FollowCore.path(forRef: ref) {
                    TalosPushCenter.shared.tapped(["action": "open", "navigate": path, "mark": tap.mark], from: keyId)
                }
            } else {
                MacSwitcher.presentFromRoot()
            }
        }
        return true
    }

    /// The fallback for a tap on the box that comes without an address: the system launches the app with its own
    /// NSUserActivity of type NSUserActivityTypeLiveActivity, and the app then looks at the box it knows (`FollowActivityCenter.tapTarget`): a
    /// box with a mark this phone made, and its top row's opaque reference. The activity itself brings nothing that is read. The result opens a
    /// thread, like a tap on a notification; nothing here approves anything. Anything else is left to Capacitor.
    private func openFollowTap(_ activities: Set<NSUserActivity>) -> Bool {
        guard activities.contains(where: { $0.activityType == NSUserActivityTypeLiveActivity }) else { return false }
        guard #available(iOS 17.2, *) else { return true }
        // The address of the same tap was just handled: that one named the Mac, this one names nothing.
        if let at = lastFollowLinkAt, Date().timeIntervalSince(at) < 3 { return true }
        // With more than one box the activity does not say which was tapped: the list opens, never a guess.
        if FollowActivityCenter.knownBoxCount() > 1 {
            MainActor.assumeIsolated { MacSwitcher.presentFromRoot() }
            return true
        }
        // The mark names the Mac the box belongs to: that Mac is opened, then the thread. No box this phone knows, or a Mac that cannot be
        // opened, shows the list and nothing more.
        MainActor.assumeIsolated {
            if let tap = FollowActivityCenter.tapTarget(),
               let keyId = FollowMarks(store: UserDefaultsMarkStore()).keyId(forMark: tap.mark), MacSwitcher.openMac(keyId: keyId) {
                TalosPushCenter.shared.tapped(["action": "open", "navigate": tap.path, "mark": tap.mark], from: keyId)
            } else {
                MacSwitcher.presentFromRoot()
            }
        }
        return true
    }

    /// A new web view for a page whose web process is stuck (TalosBridgeViewController.rebuildWebView). The old controller and its
    /// web process go with it (`retire` lets go of the old web view). A sheet over the old one (the in-app viewer, Safari) is closed first, without animation, and the swap
    /// follows in its completion: a presented sheet would keep the old controller on screen and alive.
    func replaceBridgeViewController() {
        guard let window else { return }
        let swap = {
            (window.rootViewController as? TalosBridgeViewController)?.retire()
            // The owner was looking at a stuck page: the new one says "Reconnecting…" until its first page is up.
            let next = TalosBridgeViewController()
            next.startsReconnecting = true
            window.rootViewController = next
        }
        if let root = window.rootViewController, root.presentedViewController != nil {
            root.dismiss(animated: false, completion: swap)
        } else {
            swap()
        }
    }

    /// The app moved to another relay (the Add-relay sheet's Done, or a pick in `MacSwitcher`): a new web view built from the saved profile, without the
    /// "Reconnecting" notice, with the old relay's audio session and push taps dropped. `enrollURL` is loaded once, so the page
    /// continues pairing with the code that was just scanned.
    func switchRelay(enrollURL: URL?) {
        guard let window else { return }
        // Now, before any dismiss: the tap or Approve that causes this switch is stored right after this call, and a later reset would wipe it.
        TalosPushCenter.shared.resetForRelaySwitch()
        let swap = {
            (window.rootViewController as? TalosBridgeViewController)?.retire()
            // The old relay's page stayed trusted from the save until now and may have stored a share token or grant meanwhile. Those are
            // named by its own pairing. It is retired, so nothing more can arrive: clear what names no pairing once more.
            self.clearRelayBoundState()
            TalosAudioPlugin.resetSession()
            let next = TalosBridgeViewController()
            next.firstPage = enrollURL
            window.rootViewController = next
        }
        // A sheet still on screen (the list of Macs, the scanner) would stay on top of the new page: it is closed first, then the swap.
        if let root = window.rootViewController, root.presentedViewController != nil {
            root.dismiss(animated: false, completion: swap)
        } else {
            swap()
        }
    }

    /// The owner chose Remove for the relay that is open: it leaves the phone's list (with its keys and data store), a fresh controller
    /// with no relay takes the window, and on it opens the list of the Macs that are left, or the native Add-relay sheet when none is.
    /// No other Mac is opened by itself: the owner picks. When the removal fails nothing changes and the owner is told.
    @MainActor
    func removeRelayThenAdd(id: String, presentSheet: @MainActor (UIViewController) -> Void = { MacSwitcher.present(from: $0) }) async {
        guard let window else { return }
        let old = window.rootViewController as? TalosBridgeViewController
        do {
            // The old page's web view still holds its data store here, so WebKit may refuse to delete it: the runtime then parks it
            // as a pending removal, and the retry after `old.retire()` (the next sweep) empties the store again before deleting it.
            try await TalosBridgeViewController.runtime().remove(id: id)
        } catch {
            (old ?? window.rootViewController)?.present(RemoveConfirm.failed(), animated: true)
            return
        }
        old?.retire()
        clearRelayBoundState()
        TalosAudioPlugin.resetSession()
        TalosPushCenter.shared.resetForRelaySwitch()
        let next = TalosBridgeViewController()
        window.rootViewController = next
        next.loadViewIfNeeded()
        presentSheet(next)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        if openFollowLink(URLContexts) { return }
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        if openFollowTap([userActivity]) { return }
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}
