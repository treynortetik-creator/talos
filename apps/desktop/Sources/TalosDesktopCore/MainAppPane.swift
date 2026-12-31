import Foundation

/// `<talos home>/run/main-app-pane`: what the app tells the bridge about Main's pane, JSON `{active, pane_pid, at}` (`at`: wall-clock ms). The bridge
/// starts the SDK Main only when it says `active: "sdk"` with `pane_pid: 0` and is fresh (under 90 s old, not more than 5 s ahead), so the app
/// rewrites it at least every `everySeconds`.
public enum MainAppPane {
  public static let file = "run/main-app-pane"
  public static let everySeconds: Double = 30

  /// Only a literal true in desktop.json keeps a failed SDK start off the pane.
  public static func sdkRecovery(_ desktop: Data?) -> Bool {
    guard let desktop, let root = (try? JSONSerialization.jsonObject(with: desktop)) as? [String: Any],
      let main = root["main"] as? [String: Any] else { return false }
    return JSONValue.bool(main["sdk_recovery"]) == true
  }

  /// `panePid`: the pane's child pid, 0 when no pane child is live. `fallback: 1` says this app takes Main back to its pane when the SDK gives up
  /// and tells the owner itself (#1814): the bridge stays silent about that stop only while it reads this in a fresh heartbeat, so an older app
  /// (no field) or one that is gone leaves the bridge telling the owner as it always did.
  public static func encode(active: MainRuntime, panePid: Int32, atMs: Double, fallback: Bool = true) -> Data {
    Data(#"{"active":"\#(active.rawValue)","at":\#(Int64(atMs)),"fallback":\#(fallback ? 1 : 0),"pane_pid":\#(max(0, panePid))}"#.utf8)
  }
}
