import AppKit
import Foundation
import TalosDesktopCore
import WebKit

/// The Talos window's page view. A page is never told where a dropped folder is, so the view keeps the folders of the last drop until
/// the page asks (`dropped_folder`). Kept before the page hears of the drop, so the answer is there when it asks.
final class TalosPageView: WKWebView {
  /// How long after a drop the page may still ask.
  static let keepSeconds: TimeInterval = 10
  private var dropped: (folders: [String], at: TimeInterval)?

  override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
    // only what comes from outside this window: a page can't name a folder by a drag of its own
    keepFolders(sender.draggingSource == nil ? Self.fileURLs(sender.draggingPasteboard) : [])
    return super.performDragOperation(sender)
  }

  static func fileURLs(_ p: NSPasteboard) -> [URL] {
    (p.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
  }

  /// Every drop replaces the last one, also a drop of plain files.
  func keepFolders(_ urls: [URL], now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
    dropped = (urls.map(\.path).filter { DroppedFolder.fileId($0) != nil }, now)
  }

  /// The folder of the last drop, once. nil when there was none, more than one, or too long ago.
  func takeFolder(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> String? {
    defer { dropped = nil }
    guard let d = dropped, d.folders.count == 1, now - d.at <= Self.keepSeconds else { return nil }
    return d.folders[0]
  }
}

extension WebController {
  /// The page saw a folder dropped and asks which one. Only a signed-in page is told, and only right after the owner's drop: its name, and
  /// a random id. Where it is stays in this app's memory under that id: no other device can name a folder here, and the bridge never
  /// learns it before the app has read the folder. On the owner's signed request the bridge asks this app to count or copy (FolderDropHelper).
  func droppedFolder(req: String) {
    guard pageReady, signedIn, let path = (webView as? TalosPageView)?.takeFolder(), let id = DroppedFolder.fileId(path) else {
      // with both true there was no single folder from the last few seconds
      PlainFailure.log("folder drop", "no folder given: page ready \(pageReady), signed in \(signedIn)")
      deliver(.folderDropped(req: req, name: nil, drop: nil, why: .notNow))
      return
    }
    guard FolderPath.isValid(path) else {
      deliver(.folderDropped(req: req, name: nil, drop: nil, why: .badName))
      return
    }
    guard DroppedFolder.isLocal(path) else {
      deliver(.folderDropped(req: req, name: nil, drop: nil, why: .notLocal))
      return
    }
    let drop = DroppedFolder.newDrop()
    guard let home = localChat?.home else {
      PlainFailure.log("folder drop", "no local home")
      deliver(.folderDropped(req: req, name: nil, drop: nil, why: .notNow))
      return
    }
    FolderDropHelper.shared.remember(home: home, drop: drop, path: path, fileId: id, configPath: SupervisorController.configPath)
    deliver(.folderDropped(req: req, name: (path as NSString).lastPathComponent, drop: drop))
  }
}
