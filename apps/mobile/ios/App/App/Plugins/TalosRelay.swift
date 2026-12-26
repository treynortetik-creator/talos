import Capacitor
import TalosRelayCore
import UIKit

/// "Add relay", "Your Macs" and "recheck" for the web (BYOR 3.1, 10d; phase 4b): `openAddRelay()` only asks the native side to open its
/// own sheet, `openMacs()` its own list of paired Macs (`MacSwitcher`). Neither takes arguments, reads any that come or answers anything,
/// so a page can never hand the app a link or an origin, or learn which other Macs are paired: the origin comes only from a stored
/// pairing or the camera scan. The list has its own method so a page that asks for it never reaches the scanner in an app build that
/// does not have the list.
@objc(TalosRelayPlugin)
public class TalosRelayPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TalosRelayPlugin"
    public let jsName = "TalosRelay"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "openAddRelay", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openMacs", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "macInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "macsShown", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "macsHidden", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recheck", returnType: CAPPluginReturnPromise)
    ]

    /// Asks for one more Mac check. It takes no arguments, never waits for the answer and never sets a result: the phone's own check
    /// decides. It runs only while the relay is verified (`TalosPluginGate`), one check at a time and 30 s apart.
    private var macsObserver: NSObjectProtocol?

    deinit { macsObserver.map(NotificationCenter.default.removeObserver) }

    public override func load() {
        // after a rename or a removal the page asks for its Mac's name again; the event carries no data
        macsObserver = NotificationCenter.default.addObserver(forName: .talosMacsChanged, object: nil, queue: .main) { [weak self] _ in
            // Kept for a page whose listener is only on its way (its Mac answered this moment).
            self?.notifyListeners("macsChanged", data: [:], retainUntilConsumed: true)
        }
    }

    @objc func recheck(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Not available here.") }
        DispatchQueue.main.async { [weak self] in
            (self?.bridge?.viewController as? TalosBridgeViewController)?.attestCoordinator?.recheckFromPage()
            call.resolve()
        }
    }

    @objc func openAddRelay(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Not available here.") }
        DispatchQueue.main.async { [weak self] in
            guard let host = self?.bridge?.viewController else { return call.reject("Not available here.") }
            // One sheet at a time: a second ask is refused, so the page never sees a false success.
            guard host.presentedViewController == nil else { return call.reject("Already open.", "already_open") }
            AddRelayViewController.present(from: host)
            call.resolve()
        }
    }

    @objc func openMacs(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Not available here.") }
        DispatchQueue.main.async { [weak self] in
            guard let host = self?.bridge?.viewController else { return call.reject("Not available here.") }
            // One sheet at a time: a second ask is refused, so the page never sees a false success.
            guard host.presentedViewController == nil else { return call.reject("Already open.", "already_open") }
            MacSwitcher.present(from: host)
            call.resolve()
        }
    }

    /// The page has its own way to the list of Macs (its signed-in screens), or no longer has: the app then shows its own "Switch Mac"
    /// (`TalosBridgeViewController.pageSaysMacs`). Neither takes arguments.
    @objc func macsShown(_ call: CAPPluginCall) { say(shown: true, call) }
    @objc func macsHidden(_ call: CAPPluginCall) { say(shown: false, call) }

    private func say(shown: Bool, _ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Not available here.") }
        DispatchQueue.main.async { [weak self] in
            (self?.bridge?.viewController as? TalosBridgeViewController)?.pageSaysMacs(shown: shown)
            call.resolve()
        }
    }

    /// What the page may know about the Macs: the name of the one it is on, whether there is more than one, and the fingerprint of its own
    /// Mac's public key (`fp`, from the scanned link), with which the page checks what that Mac signs. Never the list or an address. It takes
    /// no arguments. The name is made on the phone (`MacNames`); nothing here comes from the server.
    @objc func macInfo(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("Not available here.") }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return call.reject("Not available here.") }
            let macs = (try? TalosBridgeViewController.runtime().store()?.list()) ?? nil ?? []
            let keyId = TalosPluginGate.keyId(self.bridge)
            let name = keyId.flatMap { MacNames.name(ofKeyId: $0, in: macs) } ?? "Mac"
            let fp = macs.first { $0.keyId == keyId }?.bridgeFp
            call.resolve(["name": name, "several": macs.count > 1, "fp": fp ?? NSNull()])
        }
    }
}
