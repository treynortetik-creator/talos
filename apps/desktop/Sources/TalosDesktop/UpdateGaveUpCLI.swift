import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Sends `UpdateGaveUp.text`, signed with the bridge key. No window, no supervisor, no lock; prints nothing. Only the default Talos
/// home, the one the guard covers: the user's folder comes from the system, and no environment variable moves it or the relay.
/// Exit 0 sent, 1 not sent.
enum UpdateGaveUpCLI {
  static func run() -> Int32 {
    guard let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir else { return 1 }
    let home = String(cString: dir) + "/.config/talos/app"
    let read = { (name: String) in FileManager.default.contents(atPath: home + "/" + name) }
    let now = Date()
    guard let key = SystemPost.key(read("bridge.key")),
      let relay = SystemPost.relayUrl(bridgeEnv: read("bridge.env"), env: [:]),
      let request = SystemPost.request(
        relayUrl: relay, key: key, thread: UpdateGaveUp.thread(config: read("config.json")), text: UpdateGaveUp.text, now: now),
      UpdateGaveUp.claim(folder: home + "/auto-update", now: now)
    else { return 1 }
    return LiveSystem().send(request) == .sent ? 0 : 1
  }
}
