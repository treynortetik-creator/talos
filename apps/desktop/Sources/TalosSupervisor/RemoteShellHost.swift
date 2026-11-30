import CryptoKit
import Foundation
import TalosDesktopCore

/// What a remote shell starts as: the executable and the name it is started under (a leading dash makes it a login shell), its arguments, its
/// environment and its folder. The app builds it from the owner's login shell, the scrubbed environment and the home folder; a test hands in a
/// stand-in.
public struct RemoteShellLaunch {
  public var executable: String
  public var execName: String
  public var args: [String]
  public var environment: [String: String]
  public var folder: String
  public init(executable: String, execName: String, args: [String] = [], environment: [String: String], folder: String) {
    self.executable = executable
    self.execName = execName
    self.args = args
    self.environment = environment
    self.folder = folder
  }
}

/// The remote shell (docs/SECURITY.md, remote terminal): `$TALOS_APP_HOME/run/shell.sock`, a Unix socket this app listens on and the bridge
/// connects to. One connection is one shell, at most one is live, and the shell ends when its connection does, for any reason. The bridge sends
/// the owner's own signed frames; this app checks every one of them itself (`RemoteShellProof`) and never takes the bridge's word. It is a
/// class of its own, apart from the Terminal pane's shell: that one has no remote path at all, and this one has exactly this.
///
/// Everything below runs on `q`, one queue: the pty's output, the connection's lines, the timers. A connection's own thread only reads bytes and
/// splits lines; it never decides anything.
public final class RemoteShellHost: @unchecked Sendable {
  public struct Opened: Equatable, Sendable {
    public var deviceId: String
    public var deviceName: String
    public init(deviceId: String, deviceName: String) {
      self.deviceId = deviceId
      self.deviceName = deviceName
    }
  }

  public struct Config {
    /// The Talos app home: `run/shell.sock`, `run/shell-seen.json` and `devices.json` are in it.
    public var home: String
    /// Asked at each open; nil when no shell can be made.
    public var launch: () -> RemoteShellLaunch?
    /// The clock the idle and total limits read (seconds, monotonic). A test moves it.
    public var now: () -> Double = Monotonic.now
    /// The wall clock in milliseconds, for the signed frames' own time.
    public var wallMs: () -> Double = { Date().timeIntervalSince1970 * 1000 }
    public var idleSeconds = RemoteShellWire.idleSeconds
    public var maxSeconds = RemoteShellWire.maxSeconds
    /// How often the limits are looked at.
    public var tickSeconds = 1.0
    /// How long a hangup is given before SIGKILL.
    public var killAfterSeconds = 2.0
    /// How long a connection may sit with no `open`.
    public var openWaitSeconds = 30.0
    /// The uid a peer must have: this process's own, except in a test of the refusal.
    public var ownUID: uid_t = getuid()
    /// A shell was started for this device.
    public var onOpen: (Opened) -> Void = { _ in }
    /// The shell ended, and why (a `closed` word, or "connection" when the bridge's connection went).
    public var onClose: (String) -> Void = { _ in }
    /// A line for the app's log: a fixed word and never anything the owner typed or the shell printed.
    public var log: (String) -> Void = { _ in }
    /// When a process started (microseconds), nil when it cannot be read. A test makes it fail.
    public var startTimeOf: (pid_t) -> UInt64? = { RemoteShellProcs.started(of: $0) }
    public init(home: String, launch: @escaping () -> RemoteShellLaunch?) {
      self.home = home
      self.launch = launch
    }
  }

  public static func path(home: String) -> String { home + "/run/shell.sock" }
  static let maxConnections = 4
  /// How often a waiting loop looks whether it was stopped (a close cannot wake a poll in progress).
  static let pollMs: Int32 = 100

  private let cfg: Config
  private let q = DispatchQueue(label: "talos.remote-shell")
  private let seen: RemoteShellSeen
  private let devicesPath: String
  private let lock = NSLock()
  private var listenFD: Int32 = -1
  private var boundInode: ino_t = 0
  private var stopped = true
  private var conns: [ObjectIdentifier: Conn] = [:]
  private var timer: DispatchSourceTimer?
  /// The live shell. Only `q` reads or writes it.
  private var live: Session?

  public init(_ config: Config) {
    cfg = config
    seen = RemoteShellSeen(path: config.home + "/run/shell-seen.json")
    devicesPath = config.home + "/devices.json"
  }

  deinit { stop() }

  public var path: String { Self.path(home: cfg.home) }
  public var isOpen: Bool { q.sync { live != nil } }

  // MARK: listening

  public func start() throws(ScreenSocket.StartError) {
    let (fd, ino) = try ScreenSocket.bindListener(path: path)
    lock.withLock {
      listenFD = fd
      boundInode = ino
      stopped = false
    }
    let t = DispatchSource.makeTimerSource(queue: q)
    t.schedule(deadline: .now() + cfg.tickSeconds, repeating: cfg.tickSeconds)
    t.setEventHandler { [weak self] in self?.checkLimits() }
    t.activate()
    timer = t
    let th = Thread { [self] in acceptLoop(fd) }
    th.name = "talos.remote-shell.accept"
    th.start()
  }

  /// Ends the live shell and every connection, stops answering and removes the socket file if it is still this host's own.
  public func stop() {
    let (fd, ino, all) = lock.withLock { () -> (Int32, ino_t, [Conn]) in
      let r = (listenFD, boundInode, Array(conns.values))
      listenFD = -1
      stopped = true
      return r
    }
    timer?.cancel()
    timer = nil
    guard fd >= 0 else { return }
    q.sync { if let s = live { end(s, why: nil, reason: "stopped") } }
    for c in all { c.close() }
    var st = stat()
    if lstat(path, &st) == 0, st.st_ino == ino, (st.st_mode & S_IFMT) == S_IFSOCK { unlink(path) }
  }

  /// "Close" on the indicator: the shell ends and the bridge is told `closed_at_mac`.
  public func closeAtMac() {
    q.async { [self] in if let s = live { end(s, why: RemoteShellWire.Why.closedAtMac, reason: RemoteShellWire.Why.closedAtMac) } }
  }

  /// A test's way to look at the limits now, on a clock it moved.
  func checkLimitsNow() { q.sync { checkLimits() } }

  private func acceptLoop(_ fd: Int32) {
    defer { close(fd) }  // closed here, not in stop(): a descriptor closed under a late accept would give its number to the next socket
    while true {
      if lock.withLock({ stopped || listenFD != fd }) { return }
      var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
      guard poll(&p, 1, Self.pollMs) > 0 else { continue }
      let c = accept(fd, nil, nil)
      if c < 0 {
        if errno == EINTR || errno == EAGAIN || errno == ECONNABORTED { continue }
        return
      }
      var uid: uid_t = 0
      var gid: gid_t = 0
      var on: Int32 = 1
      setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
      var wait = timeval(tv_sec: 5, tv_usec: 0)  // a bridge that stops reading cannot hold the queue for long
      setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
      let conn = Conn(c)
      let admitted = lock.withLock { () -> Bool in
        guard !stopped, listenFD == fd, conns.count < Self.maxConnections, getpeereid(c, &uid, &gid) == 0, uid == cfg.ownUID else { return false }
        conns[ObjectIdentifier(conn)] = conn
        return true
      }
      guard admitted else {
        conn.finish()
        continue
      }
      let t = Thread { [self] in
        readLoop(conn)
        lock.withLock { _ = conns.removeValue(forKey: ObjectIdentifier(conn)) }
        q.async { [self] in connectionGone(conn) }
      }
      t.name = "talos.remote-shell.client"
      t.start()
    }
  }

  /// Reads bytes and cuts lines; each whole line goes to `q` in order. A line over the limit, or a connection with no `open` for too long, ends it.
  private func readLoop(_ conn: Conn) {
    defer { conn.finish() }
    var buf = Data()
    var chunk = [UInt8](repeating: 0, count: 16 * 1024)
    var idleMs = 0
    while true {
      while let nl = buf.firstIndex(of: 0x0A) {
        let line = Data(buf[buf.startIndex..<nl])
        buf = Data(buf[buf.index(after: nl)...])
        q.async { [self] in handle(conn, line) }
      }
      if buf.count > RemoteShellWire.maxLineBytes { return }
      var p = pollfd(fd: conn.fd, events: Int16(POLLIN), revents: 0)
      let ready = poll(&p, 1, Self.pollMs)
      if ready == 0 {
        idleMs += Int(Self.pollMs)
        if !conn.hasShell, Double(idleMs) >= cfg.openWaitSeconds * 1000 { return }
        continue
      }
      if ready < 0 {
        if errno == EINTR { continue }
        return
      }
      let n = chunk.withUnsafeMutableBytes { read(conn.fd, $0.baseAddress, min($0.count, RemoteShellWire.maxLineBytes + 1 - buf.count)) }
      if n <= 0 { return }
      buf.append(contentsOf: chunk[0..<n])
      idleMs = 0
    }
  }

  // MARK: one line (on q)

  private func handle(_ conn: Conn, _ line: Data) {
    guard !conn.isClosed else { return }
    guard let op = RemoteShellWire.parse(line) else {
      cfg.log("remote shell: a line that is not one of the contract's ops; the connection is closed")
      return drop(conn)
    }
    if case .open(let signed) = op { return open(conn, signed) }
    guard let s = live, s.conn === conn else { return drop(conn) }  // anything but an open before the shell is up
    switch op {
    case .open: break
    case .input(let signed): input(s, signed)
    case .resize(let cols, let rows): s.pty.resize(cols: cols, rows: rows)
    case .keyframe:
      if let k = s.pty.keyframe() {
        if !s.conn.send(RemoteShellWire.key(at: k.at, bytes: k.bytes)) { end(s, why: nil, reason: "connection") }
      } else {
        end(s, why: "keyframe", reason: "keyframe")
      }
    case .close(let why): end(s, why: nil, reason: why)
    }
  }

  /// A connection that ends its shell by being closed (a bad line, an op that cannot come yet).
  private func drop(_ conn: Conn) {
    if let s = live, s.conn === conn { end(s, why: nil, reason: "connection") } else { conn.close() }
  }

  private func refuse(_ conn: Conn, _ why: String) {
    _ = conn.send(RemoteShellWire.closed(why: why))
    conn.close()
  }

  private func open(_ conn: Conn, _ signed: Data) {
    let devices = devicesPath
    let verdict = RemoteShellProof.verifyOpen(
      signed, nowMs: cfg.wallMs(), pinnedKey: { DeviceKeys.pinnedKey($0, devicesPath: devices) }, isSeen: { seen.contains($0) })
    guard case .success(let o) = verdict else {
      if case .failure(let r) = verdict { cfg.log("remote shell: an open was refused (\(r.rawValue))") }
      return refuse(conn, RemoteShellWire.Why.refused)
    }
    // the id is written down as soon as the frame is verified, before anything else is decided (one that is answered `too_many` is as spent as
    // one that starts a shell: its copy must not start one when the live shell has ended); if it cannot be written, nothing starts
    guard seen.record(o.frameId, atMs: cfg.wallMs()) else {
      cfg.log("remote shell: the seen-id list could not be written; nothing was started")
      return refuse(conn, RemoteShellWire.Why.refused)
    }
    guard live == nil else {
      cfg.log("remote shell: a second open while one is live")
      return refuse(conn, RemoteShellWire.Why.tooMany)
    }
    guard let launch = cfg.launch() else { return refuse(conn, RemoteShellWire.Why.noShell) }
    let cols = RemoteShellWire.clamp(o.cols, RemoteShellWire.colsRange)
    let rows = RemoteShellWire.clamp(o.rows, RemoteShellWire.rowsRange)
    let s = Session(conn: conn, opener: o.deviceId, termId: o.termId, now: cfg.now())
    s.pty = RemoteShellPty(
      queue: q, cols: cols, rows: rows, startTimeOf: cfg.startTimeOf,
      onOut: { [weak self, weak s] at, bytes in
        guard let self, let s, self.live === s else { return }
        if !s.conn.send(RemoteShellWire.out(at: at, bytes: bytes)) { self.end(s, why: nil, reason: "connection") }
      },
      onExit: { [weak self, weak s] in
        guard let self, let s else { return }
        self.end(s, why: RemoteShellWire.Why.shellEnded, reason: RemoteShellWire.Why.shellEnded)
      })
    guard s.pty.start(launch) else {
      s.pty.hangUp(killAfter: cfg.killAfterSeconds)
      return refuse(conn, s.pty.refusedForNoStartTime ? RemoteShellWire.Why.refused : RemoteShellWire.Why.noShell)
    }
    live = s
    conn.markShell()
    let name = DeviceKeys.label(of: o.deviceId, devicesPath: devices)
    cfg.log("remote shell: opened for a paired device")
    if !conn.send(RemoteShellWire.opened(termId: o.termId, cols: cols, rows: rows)) { return end(s, why: nil, reason: "connection") }
    cfg.onOpen(Opened(deviceId: o.deviceId, deviceName: name))
  }

  private func input(_ s: Session, _ signed: Data) {
    let devices = devicesPath
    let verdict = RemoteShellProof.verifyInput(
      signed, nowMs: cfg.wallMs(), pinnedKey: { DeviceKeys.pinnedKey($0, devicesPath: devices) }, opener: s.opener, termId: s.termId,
      last: s.lastN, isSeen: { s.hasSeen($0) })
    guard case .success(let i) = verdict else {
      // nothing is written; the bridge hears the last `n` that was
      if case .failure(let r) = verdict { cfg.log("remote shell: an input frame was refused (\(r.rawValue))") }
      if !s.conn.send(RemoteShellWire.inputAck(n: s.lastN)) { end(s, why: nil, reason: "connection") }
      return
    }
    s.remember(i.frameId)
    guard s.pty.write(i.bytes) else { return end(s, why: RemoteShellWire.Why.inputFailed, reason: RemoteShellWire.Why.inputFailed) }
    s.lastN = i.n
    s.lastInputAt = cfg.now()
    if !s.conn.send(RemoteShellWire.inputAck(n: i.n)) { end(s, why: nil, reason: "connection") }
  }

  private func connectionGone(_ conn: Conn) {
    if let s = live, s.conn === conn { end(s, why: nil, reason: "connection") }
  }

  private func checkLimits() {
    guard let s = live else { return }
    let t = cfg.now()
    if t - s.openedAt >= Double(cfg.maxSeconds) {
      end(s, why: RemoteShellWire.Why.max, reason: RemoteShellWire.Why.max)
    } else if t - s.lastInputAt >= Double(cfg.idleSeconds) {
      end(s, why: RemoteShellWire.Why.idle, reason: RemoteShellWire.Why.idle)
    }
  }

  /// The one way a shell ends: `why` is told to the bridge first (nil: the bridge already knows, or is gone), the connection is closed, the shell
  /// is hung up and the owner's indicator is told. A second call for the same shell does nothing.
  private func end(_ s: Session, why: String?, reason: String) {
    guard live === s else { return }
    live = nil
    if let why { _ = s.conn.send(RemoteShellWire.closed(why: why)) }
    s.conn.close()
    s.pty.hangUp(killAfter: cfg.killAfterSeconds)
    cfg.log("remote shell: closed (\(reason))")
    cfg.onClose(reason)
  }

  // MARK: the shell and its connection

  private final class Session {
    let conn: Conn
    let opener: String
    let termId: String
    let openedAt: Double
    var lastInputAt: Double
    var lastN = 0
    var pty: RemoteShellPty!
    private var ids = Set<String>()
    private var order: [String] = []
    init(conn: Conn, opener: String, termId: String, now: Double) {
      self.conn = conn
      self.opener = opener
      self.termId = termId
      openedAt = now
      lastInputAt = now
    }
    func hasSeen(_ id: String) -> Bool { ids.contains(id) }
    func remember(_ id: String) {
      ids.insert(id)
      order.append(id)
      if order.count > 4096 { ids.remove(order.removeFirst()) }
    }
  }

  private final class Conn: @unchecked Sendable {
    let fd: Int32
    private let lock = NSLock()
    private var closed = false
    /// Set the moment the connection is told to end (by `close()`), before its reader has noticed: a line that is already waiting for the queue
    /// is then not handled, and nothing more is written to it.
    private var dead = false
    private var shell = false
    init(_ fd: Int32) { self.fd = fd }

    var isClosed: Bool { lock.withLock { closed || dead } }
    var hasShell: Bool { lock.withLock { shell } }
    func markShell() { lock.withLock { shell = true } }

    /// One line. False when it could not be written whole (the peer went, or did not read for five seconds).
    func send(_ data: Data) -> Bool {
      var out = data
      out.append(0x0A)
      return lock.withLock {
        guard !closed, !dead else { return false }
        return out.withUnsafeBytes { buf in
          var off = 0
          while off < buf.count {
            let n = write(fd, buf.baseAddress! + off, buf.count - off)
            if n < 0, errno == EINTR { continue }
            if n <= 0 { return false }
            off += n
          }
          return true
        }
      }
    }

    /// Wakes the reader, which then ends; the descriptor is closed there (`finish`).
    func close() {
      lock.withLock {
        dead = true
        if !closed { shutdown(fd, SHUT_RDWR) }
      }
    }

    /// Closes the descriptor, once. Only the reading thread (or the accept loop, for a connection it refused) calls it.
    func finish() {
      lock.withLock {
        guard !closed else { return }
        closed = true
        Darwin.close(fd)
      }
    }
  }
}
