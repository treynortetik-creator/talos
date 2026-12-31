import Combine
import Foundation
import TalosDesktopCore

/// Tell this home's existing helper which live process to watch. No path or command in the file. The helper requires a
/// crash reported by the kernel AND this same pid still on file. Losing either leaves the app closed.
@MainActor
enum CrashReopen {
  private static var observation: AnyCancellable?
  private static var file: String?
  private static let pid = Data(String(getpid()).utf8)

  static func follow(home: String) {
    guard Bundle.main.bundleIdentifier == AppMover.bundleID else { return }
    stop()
    let path = SdkHostFacts.dir(talosHome: home) + "/app-watch"
    file = path
    observation = UpdateController.shared.$status.combineLatest(RemoveTalos.shared.$isRunning)
      .map { status, removing in removing || (status.isBusy && status != .checking) }
      .removeDuplicates()
      .sink { held in
        if held { withdraw() } else { try? AtomicFile.write(pid, to: path) }
      }
  }

  private static func withdraw() {
    guard let file else { return }
    var st = stat()
    if lstat(file, &st) == 0, st.st_mode & S_IFMT == S_IFREG, st.st_size == Int64(pid.count),
      FileManager.default.contents(atPath: file) == pid { unlink(file) }
  }

  static func stop() {
    observation = nil
    withdraw()
    file = nil
  }
}
