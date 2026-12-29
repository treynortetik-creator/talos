import CryptoKit
import Darwin
import Foundation
import TalosDesktopCore
import os

/// A GET with a byte cap and a time limit; redirects followed only to https (or, for a local test feed, nowhere else). macOS sends it through
/// the proxy set by hand in the Mac's settings; one that fails there is asked for once more without it. A proxy that wants a password, says no
/// or doesn't answer comes second, so that nobody waits for it, or is asked for its password by macOS, where a direct way works.
public enum CappedFetch {
  final class Box: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let max: Int
    let out: FileHandle?
    /// Told the bytes received so far, on the session's own queue.
    let progress: @Sendable (Int) -> Void
    var data = Data()
    var count = 0
    var failed = false
    /// Where it ended (a release sends on to another host), and whether a certificate this Mac doesn't trust ended it.
    var host: String?
    var certificate = false
    let done = DispatchSemaphore(value: 0)
    init(max: Int, out: FileHandle?, progress: @escaping @Sendable (Int) -> Void) {
      self.max = max
      self.out = out
      self.progress = progress
    }
    func urlSession(
      _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
      completionHandler: @escaping (URLRequest?) -> Void
    ) {
      if request.url?.scheme?.lowercased() == "https" { completionHandler(request) } else {
        failed = true
        completionHandler(nil)
      }
    }
    func urlSession(
      _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
      completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
      if let h = response as? HTTPURLResponse, h.statusCode != 200 { failed = true }
      if response.expectedContentLength > Int64(max) { failed = true }
      completionHandler(failed ? .cancel : .allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive d: Data) {
      count += d.count
      guard count <= max, !failed else {
        failed = true
        dataTask.cancel()
        return
      }
      if let out { out.write(d) } else { data.append(d) }
      progress(count)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
      if error != nil { failed = true }
      host = (task.currentRequest ?? task.originalRequest)?.url?.host
      certificate = [NSURLErrorServerCertificateUntrusted, NSURLErrorServerCertificateHasUnknownRoot].contains((error as NSError?)?.code)
      done.signal()
    }
    /// A proxy that wants a password this Mac hasn't kept: no question on screen in the middle of a look for updates.
    func urlSession(
      _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
      completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      let typed = [NSURLAuthenticationMethodDefault, NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodHTTPDigest, NSURLAuthenticationMethodNTLM]
      let asks = challenge.protectionSpace.isProxy() && typed.contains(challenge.protectionSpace.authenticationMethod)
        && (challenge.proposedCredential == nil || challenge.previousFailureCount > 0)
      completionHandler(asks ? .cancelAuthenticationChallenge : .performDefaultHandling, nil)
    }
  }

  static func get(
    _ url: URL, max: Int, timeout: Double, out: FileHandle?, direct: Bool, progress: @escaping @Sendable (Int) -> Void = { _ in }
  ) -> Box {
    let box = Box(max: max, out: out, progress: progress)
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = min(timeout, 60)
    config.timeoutIntervalForResource = timeout
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    if direct { config.connectionProxyDictionary = [:] }
    let session = URLSession(configuration: config, delegate: box, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    session.dataTask(with: url).resume()
    // the resource limit ends the task; this wait is only a floor under it
    if box.done.wait(timeout: .now() + timeout + 30) != .success { box.failed = true }
    stops.withLock { $0[url] = box.failed ? (box.host ?? url.host ?? "", box.certificate) : nil }
    return box
  }

  /// Where the last try for an address ended, while it failed.
  private static let stops = OSAllocatedUnfairLock<[URL: (host: String, certificate: Bool)]>(initialState: [:])

  /// What on the network stopped the last try for `url`, and what to ask the IT team; nil when it was something else.
  public static func blocked(_ url: URL) -> String? {
    guard let stop = stops.withLock({ $0[url] }), let there = URL(string: "https://\(stop.host)") else { return nil }
    let said = MacProxy.forURL(there).flatMap { MacProxy.answer($0, to: stop.host) }.map(String.init) ?? ""
    return MacProxy.blocked(stop.certificate ? "certificate problem" : "", proxyAnswer: said, address: there.absoluteString, then: "Then try again.")
  }

  /// The ways to try, in order: `direct` or not.
  private static func ways(_ url: URL) -> [Bool] {
    guard url.scheme?.lowercased() == "https", let host = url.host, let proxy = MacProxy.forURL(url) else { return [false] }
    return order(MacProxy.answer(proxy, to: host))
  }
  static func order(_ said: Int?) -> [Bool] { said == nil || said == 403 || said == 407 ? [true, false] : [false, true] }

  public static func data(_ url: URL, _ max: Int, _ timeout: Double) -> Data? {
    for direct in ways(url) {
      let box = get(url, max: max, timeout: timeout, out: nil, direct: direct)
      if !box.failed { return box.data }
    }
    return nil
  }

  public static func file(
    _ url: URL, _ path: String, _ max: Int, _ timeout: Double, _ progress: @escaping @Sendable (Int) -> Void
  ) -> Bool {
    for direct in ways(url) {
      guard FileManager.default.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600]),
        let h = FileHandle(forWritingAtPath: path)
      else { return false }
      let ok = get(url, max: max, timeout: timeout, out: h, direct: direct, progress: progress).failed == false
      try? h.close()
      if ok { return true }
      try? FileManager.default.removeItem(atPath: path)
    }
    return false
  }
}

/// The live process table for `BackgroundWork`: every process's pid, parent and name (`KERN_PROC_ALL`), and the argv of the few
/// whose name `BackgroundWork.wantsArgv` lists (node, bun, a native install's version name, a shell, git).
public enum ProcTable {
  public static func live() -> [BackgroundWork.Proc]? {
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
    var size = 0
    guard sysctl(&mib, 4, nil, &size, nil, 0) == 0, size > 0 else { return nil }
    size += size / 4  // room for processes started in between
    var procs = [kinfo_proc](repeating: kinfo_proc(), count: size / MemoryLayout<kinfo_proc>.stride)
    guard sysctl(&mib, 4, &procs, &size, nil, 0) == 0 else { return nil }
    let n = size / MemoryLayout<kinfo_proc>.stride
    return procs.prefix(n).map { p in
      var c = p.kp_proc.p_comm
      let name = withUnsafeBytes(of: &c) { raw in
        String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
      }
      let pid = p.kp_proc.p_pid
      let argv = BackgroundWork.wantsArgv(name) ? ProcessInspect.snapshot(pid)?.argv : nil
      return BackgroundWork.Proc(pid: pid, ppid: p.kp_eproc.e_ppid, name: name, argv: argv)
    }
  }

  /// The background work under these pane processes, as one reason ("background work: zsh (pid 412), ..." in the log); nil when
  /// there is none. A table that cannot be read is a reason too: unknown is not quiet.
  public static func waitReason(panes: [Int32], table: [BackgroundWork.Proc]? = live()) -> UpdateWaitReason? {
    guard !panes.isEmpty else { return nil }
    guard let table else { return .processListUnreadable }
    let found = BackgroundWork.offenders(table, panes: panes)
    guard !found.isEmpty else { return nil }
    return .backgroundWork(found.prefix(5).map { "\($0.name) (pid \($0.pid))" }.joined(separator: ", "))
  }

  /// The updater's two background-work looks, Main's pane first, then the thread agents' panes, whose reason says it is theirs.
  public static func waitReasons(
    mainPane: Int32?, threadPanes: [Int32], table: @autoclosure () -> [BackgroundWork.Proc]? = live()
  ) -> [UpdateWaitReason] {
    var why: [UpdateWaitReason] = []
    if let p = mainPane, let bg = waitReason(panes: [p], table: table()) { why.append(bg) }
    if !threadPanes.isEmpty, let bg = waitReason(panes: threadPanes, table: table()) { why.append(bg.underThreads) }
    return why
  }

  /// `waitReason` as its log token.
  public static func reason(panes: [Int32], table: [BackgroundWork.Proc]? = live()) -> String? {
    waitReason(panes: panes, table: table)?.logToken
  }
}

/// The updater's file helpers: a file's size and sha256, and the detached swap.
extension AutoUpdater {
  static func fileSize(_ path: String) -> Int? {
    var st = stat()
    guard lstat(path, &st) == 0, st.st_mode & S_IFMT == S_IFREG, st.st_uid == getuid() else { return nil }
    return Int(st.st_size)
  }

  /// Lowercase hex sha256 of a file, read in pieces.
  static func sha256(_ path: String) -> String? {
    guard let h = FileHandle(forReadingAtPath: path) else { return nil }
    defer { try? h.close() }
    var hasher = SHA256()
    while true {
      // nil or empty: the end of the file; a read that throws is no hash
      let chunk: Data?
      do { chunk = try h.read(upToCount: 1 << 20) } catch { return nil }
      guard let chunk, !chunk.isEmpty else { break }
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// posix_spawn in a new session (it outlives this app and gets no signal meant for its group), stdin from /dev/null, output to `log`.
  public static func spawnDetached(_ argv: [String], _ env: [String: String], _ log: String) -> Int32? {
    var attr: posix_spawnattr_t?
    posix_spawnattr_init(&attr)
    defer { posix_spawnattr_destroy(&attr) }
    ChildSignals.configure(&attr, flags: POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT)
    var fa: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&fa)
    defer { posix_spawn_file_actions_destroy(&fa) }
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0)
    posix_spawn_file_actions_addopen(&fa, 1, log, O_WRONLY | O_CREAT | O_APPEND, 0o600)
    posix_spawn_file_actions_adddup2(&fa, 1, 2)
    let cArgs = argv.map { strdup($0) } + [nil]
    let cEnv = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { (cArgs + cEnv).forEach { free($0) } }
    var pid: pid_t = 0
    let rc = posix_spawn(&pid, argv[0], &fa, &attr, cArgs, cEnv)
    return rc == 0 ? pid : nil
  }
}

extension AutoUpdater {
  /// The update window's Install this update while automatic updates are off (#1323): the owner's check for this one release, then the
  /// usual fetch, verify, quiet wait and install. The setting stays off; `once` ends with that check or install.
  public func installOnce() {
    ownerAsk {
      self.once = true
      self.manualCheckLocked(manual: true)
    }
  }
}
