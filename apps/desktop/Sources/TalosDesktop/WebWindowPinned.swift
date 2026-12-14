import Foundation
import TalosDesktopCore

/// The device id the window signed in as, kept for the menu (which refreshes on every open without asking the page again).
@MainActor
private enum DeviceIdCache {
  static var id: (host: String, value: String)?
}

extension WebController {
  /// Reads the window's device id (`/api/me`, or the cached one) and `<home>/devices.json`, and says whether the device is pinned here.
  /// Signed out: nil. Nothing is asked of the relay beyond the id the page already holds.
  func refreshDevicePinned(useCachedId: Bool = false) {
    guard signedIn, let home = localChat?.home, let host = relay?.host else {
      if devicePinned != nil { devicePinned = nil }
      return
    }
    Task { [weak self] in
      guard let self else { return }
      var id = useCachedId && DeviceIdCache.id?.host == host ? DeviceIdCache.id?.value : nil
      if id == nil {
        id = await thisDeviceId()
        DeviceIdCache.id = id.map { (host, $0) }
      }
      guard signedIn, relay?.host == host else { return }  // the page moved on while this waited
      let answer = id.flatMap { id in PinnedDevices.contains(id: id, home: home) }
      // The answer only decides what is OFFERED (the menu item, the Settings button). Nothing here signs the window out or starts a
      // pairing: that happens only inside the owner's own click on Connect this Mac (the sign-in action in SignIn.swift).
      devicePinned = answer
    }
  }
}
