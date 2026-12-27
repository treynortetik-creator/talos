import Capacitor
import Foundation
import TalosPushCore

/// `TalosWidgets`: the page's half of the owner's lists on the Home Screen. Calls run only while the web view is on its own Mac's server
/// (`TalosPluginGate`), and touch only that pairing's key. The page can set the key and never read it back.
///   getStatus()          -> { supported: true, id?: String }   id = the name of the key this phone holds for this Mac
///   setKey({id, secret}) keeps the key the server made for this phone
///   choose({widgetId})   the list Apple's Add Widget screen shows first
///   refresh()            a list changed: iOS draws the widgets again
///   clear()              sign-out: the key goes, and the widgets lose their words
@objc(TalosWidgetsPlugin)
public class TalosWidgetsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TalosWidgetsPlugin"
    public let jsName = "TalosWidgets"
    public let pluginMethods: [CAPPluginMethod] = ["getStatus", "setKey", "choose", "refresh", "clear"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    /// The pairing the page is on, or nil after refusing the call.
    private func pairing(_ call: CAPPluginCall) -> String? {
        guard TalosPluginGate.allows(bridge), let keyId = TalosPluginGate.keyId(bridge) else {
            call.reject("not allowed from this page")
            return nil
        }
        return keyId
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        guard let keyId = pairing(call) else { return }
        var out: [String: Any] = ["supported": true]
        if let key = HomeListKeys.load(keyId: keyId) { out["id"] = key.id }
        call.resolve(out)
    }

    @objc func setKey(_ call: CAPPluginCall) {
        guard let keyId = pairing(call) else { return }
        guard let key = HomeList.Key(id: call.getString("id") ?? "", secret: call.getString("secret") ?? ""), HomeListKeys.save(key, keyId: keyId)
        else { return call.reject("not saved") }
        HomeListKeys.reload()
        call.resolve()
    }

    @objc func choose(_ call: CAPPluginCall) {
        guard let keyId = pairing(call) else { return }
        guard let id = call.getString("widgetId"), HomeList.Key.isId(id, prefix: "wd_"), var key = HomeListKeys.load(keyId: keyId)
        else { return call.reject("no such list") }
        key.chosen = id
        key.chosenAt = Date()
        _ = HomeListKeys.save(key, keyId: keyId)
        call.resolve()
    }

    @objc func refresh(_ call: CAPPluginCall) {
        guard pairing(call) != nil else { return }
        HomeListKeys.reload()
        call.resolve()
    }

    @objc func clear(_ call: CAPPluginCall) {
        guard let keyId = pairing(call) else { return }
        HomeListKeys.clear(keyId: keyId)
        call.resolve()
    }
}
