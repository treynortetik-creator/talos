import Foundation

/// Which devices this Mac has pinned: the bridge's `devices.json` (`{devices: [{id, revoked_at?}]}`), the same file `DeviceKeys` reads for
/// the owner's signature. The Talos window can be signed in as a device this Mac does not know (`talos-app init --relay-url` after setup
/// makes a new key and an empty list) (#1362).
public enum PinnedDevices {
  /// true: listed and not revoked. false: the file is missing, the id is not in it, or any entry for it is revoked (the bridge keeps a
  /// tombstone). nil: the file is there but cannot be read as a device list; that says nothing about the id.
  public static func contains(id: String, devicesJson: Data?) -> Bool? {
    guard let data = devicesJson else { return false }
    guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let devices = root["devices"] as? [[String: Any]]
    else { return nil }
    let mine = devices.filter { $0["id"] as? String == id }
    if mine.isEmpty { return false }
    return !mine.contains { $0["revoked_at"] != nil && !($0["revoked_at"] is NSNull) }
  }

  /// The same, from `<home>/devices.json`: a missing file is false, one that cannot be read (a link, too big, not a file) is nil.
  public static func contains(id: String, home: String) -> Bool? {
    switch SmallFile.read(path: home + "/devices.json", maxBytes: 256 * 1024) {
    case .absent: return contains(id: id, devicesJson: nil)
    case .invalid: return nil
    case .data(let d): return contains(id: id, devicesJson: d)
    }
  }
}

/// When the menu (and Phone & Mac) offers Connect this Mac.
public enum ConnectOffer {
  /// A signed-out window always; a signed-in one only when its device is known not to be pinned on this Mac. Loading and unreachable never:
  /// the page has not said who it is.
  public static func show(page: PageState, devicePinned: Bool?) -> Bool {
    switch page {
    case .signedOut: return true
    case .signedIn: return devicePinned == false
    case .loading, .unreachable: return false
    }
  }

  /// Connect this Mac signs the window out first when it is signed in as a device that is not pinned: a signed-in page has no pairing to do.
  public static func signsOutFirst(page: PageState, devicePinned: Bool?) -> Bool { page == .signedIn && devicePinned == false }
}
