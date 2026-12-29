import AppKit
import ImageIO
import TalosDesktopCore
import WebKit

/// Only the isolated input guard can ask. The page supplies a media id or a complete text preview, never a path or URL.
@MainActor
final class FileCopy: NSObject, WKScriptMessageHandlerWithReply {
  private let gate: NativeBridge
  private let current: (WKWebView, String) -> Bool

  private init(_ gate: NativeBridge, current: @escaping (WKWebView, String) -> Bool) {
    self.gate = gate
    self.current = current
  }

  static func install(in cfg: WKWebViewConfiguration, gate: NativeBridge, current: @escaping (WKWebView, String) -> Bool) {
    cfg.userContentController.addScriptMessageHandler(FileCopy(gate, current: current), contentWorld: SyntheticInputGuard.world, name: "talosCopy")
    _ = ClipboardFiles.shared
  }

  func userContentController(
    _ controller: WKUserContentController, didReceive message: WKScriptMessage,
    replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
  ) {
    guard let view = message.webView, gate.accept(message.frameInfo, mainFrameURL: view.url),
      let body = message.body as? [String: Any], let id = body["id"] as? String, let request = body["request"] as? String,
      let window = view.window as? WebNSWindow, window.takeCopyPress(id, request: request), current(view, id),
      let name = body["name"] as? String, (1...200).contains(name.utf8.count),
      name.utf8.first != 46, name.rangeOfCharacter(from: CharacterSet(charactersIn: "/:\\").union(.controlCharacters)) == nil
    else { return replyHandler(false, nil) }
    let text = body["text"] as? String
    if let text {
      guard id.isEmpty, text.utf8.count <= 2 * 1024 * 1024 else { return replyHandler(false, nil) }
    } else {
      guard id.wholeMatch(of: #/md_[0-9A-HJKMNP-TV-Z]{26}/#) != nil else { return replyHandler(false, nil) }
    }
    let source = gate.relay.url.appending(path: "media/\(id)").appending(queryItems: [URLQueryItem(name: "c", value: "2")])
    ClipboardFiles.shared.copy(view, source, name, text) { [weak view, weak self] ready in
      guard let view, self?.current(view, id) == true else { return replyHandler(false, nil) }
      replyHandler(ready(), nil)
    }
  }
}

@MainActor
private final class ClipboardFiles: NSObject, WKDownloadDelegate {
  static let shared = ClipboardFiles()
  private let root = URL.cachesDirectory.appending(path: "Talos-Clipboard", directoryHint: .isDirectory)
  private let fm = FileManager.default
  private let limit = 500_000_000
  private var active: WKDownload?
  private var target: URL?
  private var source: URL?
  private var expected = 0
  private var name = ""
  private var change = 0
  private var completion: ((() -> Bool) -> Void)?
  private var timeout: Task<Void, Never>?

  private override init() {
    super.init()
    try? prune(reserving: 0)
    Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in
      Task { @MainActor in try? ClipboardFiles.shared.prune(reserving: 0) }
    }
  }

  /// Each copy owns one private directory. Never descend through a link.
  private func prune(reserving bytes: Int) throws {
    try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    guard try fm.attributesOfItem(atPath: root.path)[.type] as? FileAttributeType == .typeDirectory else { throw CocoaError(.fileWriteUnknown) }
    var copies: [(URL, Date, Int)] = []
    for dir in try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
      guard UUID(uuidString: dir.lastPathComponent) != nil, dir.lastPathComponent != target?.deletingLastPathComponent().lastPathComponent else { continue }
      let attrs = try fm.attributesOfItem(atPath: dir.path)
      guard attrs[.type] as? FileAttributeType == .typeDirectory else { continue }
      let date = attrs[.creationDate] as? Date ?? .distantPast
      let files = try fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
      if date.timeIntervalSinceNow <= -86400 || files.isEmpty {
        try fm.removeItem(at: dir)
        continue
      }
      var size = 0
      for file in files {
        let a = try fm.attributesOfItem(atPath: file.path)
        size += (a[.size] as? NSNumber)?.intValue ?? limit
      }
      copies.append((dir, date, size))
    }
    var total = bytes
    for (dir, _, size) in copies.sorted(by: { $0.1 > $1.1 }) {
      if total + size > limit { try fm.removeItem(at: dir) } else { total += size }
    }
  }

  private func destination(_ size: Int) throws -> URL {
    guard (0...limit).contains(size) else { throw CocoaError(.fileWriteOutOfSpace) }
    try prune(reserving: size)
    let dir = root.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    let file = dir.appending(component: name, directoryHint: .notDirectory)
    target = file
    expected = size
    return file
  }

  func copy(_ view: WKWebView, _ url: URL, _ name: String, _ text: String?, done: @escaping (() -> Bool) -> Void) {
    guard completion == nil else { return done { false } }
    change = NSPasteboard.general.changeCount
    completion = done
    self.name = name
    source = url
    if let text {
      do {
        let data = Data(text.utf8)
        try data.write(to: destination(data.count), options: .withoutOverwriting)
        finish(true)
      } catch { finish(false) }
      return
    }
    view.startDownload(using: URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)) { download in
      self.active = download
      download.delegate = self
      self.timeout = Task {
        do { try await Task.sleep(for: .seconds(180)) } catch { return }
        download.cancel { _ in }
        self.finish(false)
      }
    }
  }

  func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                decisionHandler: @escaping @MainActor @Sendable (WKDownload.RedirectPolicy) -> Void) {
    decisionHandler(.cancel)
    if download === active { finish(false) }
  }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
    guard download === active else { return completionHandler(nil) }
    guard (response as? HTTPURLResponse)?.statusCode == 200, response.url == source,
      let url = try? destination(Int(response.expectedContentLength))
    else { completionHandler(nil); finish(false); return }
    completionHandler(url)
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    if download === active { finish(false) }
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard download === active, let file = target else { return }
    Task {
      let png = await Task.detached { Self.picture(file) }.value
      if download === active { finish(true, png: png) }
    }
  }

  private func finish(_ success: Bool, png: Data? = nil) {
    timeout?.cancel()
    timeout = nil
    var kept = false
    completion? {
      guard success, let file = self.target, let attrs = try? self.fm.attributesOfItem(atPath: file.path),
        attrs[.type] as? FileAttributeType == .typeRegular, (attrs[.size] as? NSNumber)?.intValue == self.expected
      else { return false }
      let mark = "0083;\(String(Int(Date().timeIntervalSince1970), radix: 16));Talos;\(UUID().uuidString)"
      let result = mark.withCString { setxattr(file.path, "com.apple.quarantine", $0, mark.utf8.count, 0, XATTR_NOFOLLOW) }
      guard result == 0 else { return false }
      let board = NSPasteboard.general
      let item = NSPasteboardItem()
      guard board.changeCount == self.change, item.setString(file.absoluteString, forType: .fileURL) else { return false }
      if let png { item.setData(png, forType: .png) }
      board.clearContents()
      kept = board.writeObjects([item])
      return kept
    }
    if !kept, let target { try? fm.removeItem(at: target.deletingLastPathComponent()) }
    completion = nil
    active = nil
    target = nil
  }

  nonisolated private static func picture(_ file: URL) -> Data? {
    guard ["png", "jpg", "jpeg", "gif", "webp", "heic", "avif", "bmp", "tiff"].contains(file.pathExtension.lowercased()),
      let image = CGImageSourceCreateWithURL(file as CFURL, nil),
      let pixels = CGImageSourceCreateThumbnailAtIndex(image, 0, [
        kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: 4096,
      ] as CFDictionary)
    else { return nil }
    let data = NSMutableData()
    guard let out = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(out, pixels, nil)
    return CGImageDestinationFinalize(out) ? data as Data : nil
  }
}
