import Foundation
import SwiftTerm
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

private final class NullDelegate: TerminalDelegate {
  func send(source: Terminal, data: ArraySlice<UInt8>) {}
}

/// The remote shell over a real `shell.sock` in a temp home, with a real pty and a real `sh` (docs/SECURITY.md, remote terminal). The phones
/// are keys made here; the clock the limits read is the tests'. Nothing here touches the real Talos home, the real login shell or the real clipboard.
@Suite("Remote shell host", .serialized)
struct RemoteShellHostTests {

  @Test func aRealShellOverARealSocketOpensPrintsTakesKeysResizesKeyframesAndCloses() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    let o = try #require(c.ops("opened").first)
    #expect(o["term_id"] as? String == RemoteShellRig.term && o["cols"] as? Int == 80 && o["rows"] as? Int == 24 && o["idle_s"] as? Int == 600 && o["max_s"] as? Int == 3600)
    #expect(r.opened.map(\.deviceName) == ["Test phone A"] && r.opened.map(\.deviceId) == [r.phone.id])
    #expect(r.host.isOpen)

    // typed input: a login shell (its name starts with a dash), in the folder it was given
    c.send("input", r.input(n: 1, "echo name=$0 dir=$(pwd) pid=$$\r"))
    #expect(c.waitOp("input_ack"))
    #expect(c.ops("input_ack").last?["n"] as? Int == 1)
    #expect(waitUntil { c.text.contains("name=-sh") })
    let pid = try #require(rigPid("pid", in: c.text), "the shell printed its pid")
    #expect(c.text.contains("dir=" + (try TestTemp.real(r.home))) || c.text.contains("dir=" + r.home))
    #expect(rigAlive(pid))

    // a window size from the owner reaches the shell's own pty
    c.send(["op": "resize", "cols": 100, "rows": 30])
    c.send("input", r.input(n: 2, "stty size; echo size=$((6*7))\r"))
    #expect(waitUntil { c.text.contains("size=42\r\n") && c.text.contains("30 100") })

    // a keyframe: the picture of what the shell shows, for exactly the bytes sent so far, and nothing cut in the middle of a sequence
    c.send(["op": "keyframe"])
    #expect(c.waitOp("key"))
    let key = try #require(c.ops("key").first)
    let out = c.output
    #expect(out.contiguous, "the out frames run on from 0 with no gap")
    #expect((key["at"] as? NSNumber)?.intValue == c.outBytesBeforeFirst("key"), "the keyframe stands for the offset the output had reached")
    let keyBytes = try #require(DeviceKeys.base64url(key["b64"] as? String ?? ""))
    #expect(keyBytes.count <= 128 * 1024)
    var opts = TerminalOptions.default
    opts.cols = 100
    opts.rows = 30
    let viewer = Terminal(delegate: NullDelegate(), options: opts)
    viewer.feed(buffer: [UInt8](keyBytes)[...])
    let screen = (0..<30).map { viewer.getLine(row: $0)?.translateToString(trimRight: true) ?? "" }.joined(separator: "\n")
    #expect(screen.contains("30 100") && screen.contains("size=42"), "the keyframe draws the shell's screen: \(screen)")

    // output after the keyframe continues from its offset
    c.send("input", r.input(n: 3, "echo after=$((1+1))\r"))
    #expect(waitUntil { c.text.contains("after=2\r\n") })
    let at = c.outBytesBeforeFirst("key")
    let later = c.ops("out").compactMap { ($0["at"] as? NSNumber)?.intValue }.filter { $0 >= at }
    #expect(later.first == at, "the next out continues from the keyframe's offset")

    // closed by the bridge: the connection ends and the shell goes
    c.send(["op": "close", "why": "closed"])
    #expect(c.waitClosed())
    #expect(waitUntil { !rigAlive(pid) }, "the shell is gone")
    #expect(waitUntil { r.closes == ["closed"] })
    #expect(!r.host.isOpen)
  }

  @Test func theSocketIsPrivateToThisUser() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    var st = stat()
    #expect(stat(r.socketPath, &st) == 0 && (st.st_mode & S_IFMT) == S_IFSOCK && (st.st_mode & 0o777) == 0o600)
    #expect(stat(r.home + "/run", &st) == 0 && (st.st_mode & 0o777) == 0o700)
  }

  @Test func aPeerThatIsNotThisUserGetsNothing() throws {
    let r = try RemoteShellRig()
    r.peerUid = getuid() &+ 1
    try r.restartHost()
    defer { r.end() }
    let c = try r.connect()
    c.send("open", r.open())
    #expect(c.waitClosed())
    #expect(c.rawBytes == 0 && r.launchCount == 0 && !r.host.isOpen)
  }

  @Test func anIdleShellIsClosedAfterTenMinutesWithoutOwnerInputAndInputStartsTheCountAgain() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo pid=$$\r"))
    #expect(waitUntil { rigPid("pid", in: c.text) != nil })
    let pid = try #require(rigPid("pid", in: c.text))
    r.clock.advance(599)
    r.host.checkLimitsNow()
    #expect(r.host.isOpen, "599 s is not idle yet")
    c.send("input", r.input(n: 2, "echo still=$((3+3))\r"))
    #expect(waitUntil { c.text.contains("still=6\r\n") })
    r.clock.advance(599)  // 599 s since the last input, 1198 s in all
    r.host.checkLimitsNow()
    #expect(r.host.isOpen, "an input started the count again")
    r.clock.advance(2)
    r.host.checkLimitsNow()
    #expect(c.waitOp("closed"))
    #expect(c.ops("closed").last?["why"] as? String == "idle")
    #expect(c.waitClosed())
    #expect(waitUntil { !rigAlive(pid) })
    #expect(r.closes == ["idle"] && !r.host.isOpen)
  }

  @Test func aShellIsClosedAfterAnHourWhateverIsTyped() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    for i in 1...6 {
      r.clock.advance(599)
      c.send("input", r.input(n: i, "echo n=\(i)\r"))
      #expect(c.waitOp("input_ack", count: i))
    }
    r.host.checkLimitsNow()
    #expect(r.host.isOpen, "3594 s in all, never idle")
    r.clock.advance(7)
    r.host.checkLimitsNow()
    #expect(c.waitOp("closed"))
    #expect(c.ops("closed").last?["why"] as? String == "max")
    #expect(c.waitClosed())
  }

  @Test func aCopyOfAnOpenIsRefusedEvenAfterTheAppRelaunches() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let frame = r.open()
    let first = try r.connect()
    first.send("open", frame)
    #expect(first.waitOp("opened"))
    first.send(["op": "close", "why": "closed"])
    #expect(first.waitClosed())
    #expect(waitUntil { !r.host.isOpen })
    for _ in 0..<2 {
      let again = try r.connect()
      again.send("open", frame)
      #expect(again.waitOp("closed") && again.ops("closed").first?["why"] as? String == "refused", "the same frame is a replay")
    }
    try r.restartHost()
    let afterRelaunch = try r.connect()
    afterRelaunch.send("open", frame)
    #expect(afterRelaunch.waitOp("closed") && afterRelaunch.ops("closed").first?["why"] as? String == "refused", "the id was written down")
    #expect(r.launchCount == 1, "one shell was ever started")
    // a new frame is fine
    let fresh = try r.connect()
    #expect(r.opened(fresh, r.open(term: "tm_01KB00000000000000000000T2")))
  }

  @Test func nothingStartsWhenTheSeenIdListCannotBeWritten() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    // the list's file is a folder: the id cannot be written down, so a copy of the frame could start a shell after a relaunch
    r.host.stop()
    try FileManager.default.createDirectory(atPath: r.home + "/run/shell-seen.json", withIntermediateDirectories: true)
    try r.makeHost()
    let c = try r.connect()
    c.send("open", r.open())
    #expect(c.waitOp("closed") && c.ops("closed").first?["why"] as? String == "refused")
    #expect(c.waitClosed() && r.launchCount == 0 && r.opened.isEmpty && !r.host.isOpen)
  }

  @Test func inputFromAnotherDeviceAGapADuplicateOrAReplayWritesNothingAndIsAnsweredWithTheLastN() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    let good = r.input(n: 1, "echo OK$((1+1))\r")
    c.send("input", good)
    #expect(c.waitOp("input_ack"))
    #expect(waitUntil { c.text.contains("OK2\r\n") })
    var acks = 1
    func refused(_ what: String, _ frame: Data) {
      c.send("input", frame)
      #expect(c.waitOp("input_ack", count: acks + 1), "\(what) is answered")
      acks += 1
      #expect(c.ops("input_ack").last?["n"] as? Int == 1, "\(what): the last n written, which is still 1")
    }
    refused("another paired device, signed right", r.input(r.other, n: 2, "echo FORGED_OTHER\r"))
    refused("a gap", r.input(n: 4, "echo FORGED_GAP\r"))
    refused("a duplicate n", r.input(n: 1, "echo FORGED_DUP\r"))
    refused("the very frame again", good)
    refused("another shell's id", r.input(n: 2, "echo FORGED_TERM\r", term: "tm_01KB00000000000000000000T9"))
    refused("a stale time", r.input(n: 2, "echo FORGED_STALE\r", ts: RemoteShellRig.wall - 121_000))
    refused("bytes changed after signing", r.input(n: 2, "echo FORGED_BYTES\r", after: { $0["bytes_b64"] = RigPhone.b64url(Data("echo FORGED_SWAP\r".utf8)) }))
    refused("a signature of another key", r.input(n: 2, "echo FORGED_SIG\r", after: { $0["osig"] = r.other.sign(["v": 1]) }))
    // the real next one still goes, and by then every refused one would have shown in the shell's own echo
    c.send("input", r.input(n: 2, "echo END$((1+1))\r"))
    #expect(waitUntil { c.text.contains("END2\r\n") })
    #expect(c.ops("input_ack").last?["n"] as? Int == 2)
    #expect(!c.text.contains("FORGED"), "nothing a refused frame carried reached the shell")
    #expect(r.host.isOpen, "a refused input does not end the shell")
  }

  @Test func anUnknownOpOnTheLiveConnectionEndsTheShellToo() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send(["op": "zap"])
    #expect(c.waitClosed())
    #expect(waitUntil { !r.host.isOpen && r.closes == ["connection"] })
  }

  @Test func aCanaryTypedAsInputIsInNoLogAndNoFileTheAppWrites() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let canary = "canary-\(UUID().uuidString.lowercased())"
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo \(canary)\r"))
    c.send("input", r.input(n: 2, "echo \(canary.uppercased())\r"))
    #expect(waitUntil { c.text.contains(canary + "\r\n") }, "it did reach the shell (and came back to the bridge, which is the point of a shell)")
    // a refused one carries it too
    c.send("input", r.input(n: 9, "echo \(canary)\r"))
    #expect(c.waitOp("input_ack", count: 3))
    r.host.closeAtMac()
    #expect(c.waitClosed())
    #expect(waitUntil { r.closes == ["closed_at_mac"] })
    // the app's own log lines: some were written, none holds it
    let lines = r.logs.lines
    #expect(lines.count >= 3, "the app logged that it opened, refused an input and closed: \(lines)")
    for l in lines { #expect(!l.lowercased().contains("canary"), "a log line holds the canary: \(l)") }
    // every file in the app's home
    var files = 0
    let e = try #require(FileManager.default.enumerator(atPath: r.home))
    for case let rel as String in e {
      let path = r.home + "/" + rel
      var isDir: ObjCBool = false
      guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue, let d = FileManager.default.contents(atPath: path) else { continue }
      files += 1
      #expect(!String(decoding: d, as: UTF8.self).lowercased().contains("canary"), "\(rel) holds the canary")
    }
    #expect(files >= 2, "devices.json and the seen-id list were there to be read")
    #expect(FileManager.default.fileExists(atPath: r.home + "/run/shell-seen.json"))
  }
}
