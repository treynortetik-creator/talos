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
  // MARK: a real session, every op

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

  @Test func outputIsCutIntoFramesOfAtMost16KiBWithOffsetsThatRunOn() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "head -c 100000 /dev/zero | tr '\\0' x; echo; echo big=$((1+8))\r"))
    #expect(waitUntil { c.text.contains("big=9\r\n") })
    let out = c.output
    #expect(out.contiguous && out.largest <= 16 * 1024 && out.bytes.count >= 100_000)
    #expect(c.ops("out").count >= 7, "more than one frame for 100 KB")
  }

  /// The bridge closes the connection on an unasked `key`, an `out` that does not continue the stream, or a `key` that is behind it.
  /// Walks every frame in the order it arrived and says what is wrong, or nil.
  static func streamFault(_ frames: [[String: Any]]) -> String? {
    var end = 0
    for (i, f) in frames.enumerated() {
      guard let op = f["op"] as? String, op == "out" || op == "key" else { continue }
      guard let at = (f["at"] as? NSNumber)?.intValue, let b = f["b64"] as? String, let raw = DeviceKeys.base64url(b) else { return "frame \(i): a malformed \(op)" }
      if op == "out" {
        if at != end { return "frame \(i): an out at \(at) when the last one ended at \(end)" }
        end += raw.count
      } else if at < end {
        return "frame \(i): a key at \(at), behind the end \(end)"
      }
    }
    return nil
  }

  @Test func aKeyIsSentOnlyInAnswerToAKeyframeAndTheOffsetsNeverBreak() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    // plenty of output, a resize, input and acks: and no keyframe op asked for yet
    c.send("input", r.input(n: 1, "head -c 60000 /dev/zero | tr '\\0' y; echo; echo one=$((20+1))\r"))
    c.send(["op": "resize", "cols": 90, "rows": 20])
    #expect(waitUntil { c.text.contains("one=21\r\n") })
    #expect(c.ops("key").isEmpty, "the app never sends a keyframe nobody asked for")
    // two keyframes asked for while the shell is still printing: two keys, each at or past the end of the output before it
    c.send("input", r.input(n: 2, "head -c 200000 /dev/zero | tr '\\0' z; echo; echo two=$((20+2))\r"))
    c.send(["op": "keyframe"])
    c.send(["op": "keyframe"])
    #expect(c.waitOp("key", count: 2))
    #expect(waitUntil { c.text.contains("two=22\r\n") })
    #expect(c.ops("key").count == 2, "one key for each keyframe op, and no other")
    #expect(Self.streamFault(c.frames) == nil, "\(Self.streamFault(c.frames) ?? "")")
    // the output after a key continues from the end of the output before it, not from anywhere else
    c.send("input", r.input(n: 3, "echo three=$((20+3))\r"))
    #expect(waitUntil { c.text.contains("three=23\r\n") })
    #expect(Self.streamFault(c.frames) == nil && c.output.contiguous)
    #expect(c.ops("key").count == 2)
  }

  @Test func theStreamCheckCatchesTheFaultsTheBridgeClosesFor() {
    func out(_ at: Int, _ n: Int) -> [String: Any] { ["op": "out", "at": at, "b64": RemoteShellWire.b64([UInt8](repeating: 0x61, count: n))] }
    func key(_ at: Int) -> [String: Any] { ["op": "key", "at": at, "b64": RemoteShellWire.b64([0x1B])] }
    #expect(Self.streamFault([out(0, 5), key(5), out(5, 3), key(9), out(8, 1)]) == nil)
    #expect(Self.streamFault([out(0, 5), out(6, 1)]) != nil, "a gap")
    #expect(Self.streamFault([out(0, 5), out(4, 1)]) != nil, "an overlap")
    #expect(Self.streamFault([out(0, 5), key(4)]) != nil, "a key behind the end")
    #expect(Self.streamFault([out(1, 5)]) != nil, "a stream that does not start at 0")
  }

  @Test func aSizeFromTheBridgeIsClampedToTheContractsRangeAndReachesThePty() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    var n = 0
    func size(_ cols: Int, _ rows: Int, expect: String) {
      c.send(["op": "resize", "cols": cols, "rows": rows])
      n += 1
      let marker = "done=\(1000 + n)\r\n"
      c.send("input", r.input(n: n, "stty size; echo done=$((1000+\(n)))\r"))
      #expect(waitUntil { c.text.contains(marker) }, "\(cols)x\(rows)")
      let before = c.text.components(separatedBy: marker).first ?? ""
      #expect(before.hasSuffix(expect + "\r\n"), "\(cols)x\(rows) became \(expect): \(before.suffix(40).debugDescription)")
    }
    size(100, 30, expect: "30 100")
    size(5000, 9999, expect: "200 500")
    size(1, 1, expect: "5 20")
    size(0, -7, expect: "5 20")
    size(20, 5, expect: "5 20")
    size(500, 200, expect: "200 500")
    #expect(c.ops("closed").isEmpty && !c.closedByPeer, "an out-of-range size is clamped, never a reason to end the shell")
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

  // MARK: the limits, on a clock the test moves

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

  // MARK: a forged open starts nothing

  @Test func aForgedOpenStartsNothingAndIsAnsweredRefused() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let stranger = RigPhone(name: "Stranger")
    let revoked = RigPhone(name: "Revoked")
    try r.writeDevices([r.phone, r.other, revoked], revoked: [revoked.id])
    let cases: [(String, Data)] = [
      ("a bad signature", r.open(after: { $0["cols"] = 120 })),
      ("another key's signature", r.open(after: { $0["osig"] = stranger.sign(["v": 1]) })),
      ("a device that was never paired", r.open(stranger)),
      ("a device that was revoked", r.open(revoked)),
      ("a stale time", r.open(ts: RemoteShellRig.wall - 121_000)),
      ("a time ahead", r.open(ts: RemoteShellRig.wall + 121_000)),
      ("the view tier", r.open(edit: { $0["tier"] = "view" })),
      ("the type tier", r.open(edit: { $0["tier"] = "type" })),
      ("a target", r.open(edit: { $0["target"] = "main" })),
      ("a field no frame has", r.open(edit: { $0["extra"] = 1 })),
      ("an input frame", r.input(n: 1, "x")),
    ]
    for (what, frame) in cases {
      let c = try r.connect()
      c.send("open", frame)
      #expect(c.waitOp("closed"), "\(what) is answered")
      #expect(c.ops("closed").first?["why"] as? String == "refused", "\(what)")
      #expect(c.waitClosed(), "\(what): the connection ends")
      #expect(c.frames.count == 1, "\(what): one answer and nothing else")
    }
    #expect(r.launchCount == 0 && r.opened.isEmpty && !r.host.isOpen, "nothing was started")
    #expect(r.closes.isEmpty)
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

  @Test func aSecondOpenWhileOneIsLiveIsTooManyAndTheFirstGoesOn() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let one = try r.connect()
    #expect(r.opened(one))
    let two = try r.connect()
    two.send("open", r.open(term: "tm_01KB00000000000000000000T2"))
    #expect(two.waitOp("closed") && two.ops("closed").first?["why"] as? String == "too_many")
    #expect(two.waitClosed())
    #expect(r.launchCount == 1)
    one.send("input", r.input(n: 1, "echo first=$((2+2))\r"))
    #expect(waitUntil { one.text.contains("first=4\r\n") })
    // when the first ends, the next can open
    one.send(["op": "close", "why": "closed"])
    #expect(one.waitClosed())
    #expect(waitUntil { !r.host.isOpen })
    let three = try r.connect()
    #expect(r.opened(three, r.open(term: "tm_01KB00000000000000000000T3")))
    // an open on the connection that already has a shell is a second open too, and ends that shell with its connection
    three.send("open", r.open(term: "tm_01KB00000000000000000000T4"))
    #expect(three.waitOp("closed") && three.ops("closed").first?["why"] as? String == "too_many")
    #expect(three.waitClosed())
    #expect(waitUntil { !r.host.isOpen })
  }

  @Test func aShellThatCannotBeMadeIsSaidSoAndNothingIsLeftOpen() throws {
    let r = try RemoteShellRig(launchNothing: true)
    defer { r.end() }
    let c = try r.connect()
    c.send("open", r.open())
    #expect(c.waitOp("closed") && c.ops("closed").first?["why"] as? String == "no_pane")
    #expect(c.waitClosed() && !r.host.isOpen && r.opened.isEmpty)
  }

  // MARK: input: only the owner's, in order, once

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

  @Test func inputBeforeAnOpenAnUnknownOpAndABadLineEndTheConnectionWithoutAnAnswer() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let lines: [(String, Data)] = [
      ("an input before an open", Data("{\"op\":\"input\",\"signed_b64url\":\"AAAA\"}".utf8)),
      ("a resize before an open", Data("{\"op\":\"resize\",\"cols\":80,\"rows\":24}".utf8)),
      ("a keyframe before an open", Data("{\"op\":\"keyframe\"}".utf8)),
      ("an unknown op", Data("{\"op\":\"zap\"}".utf8)),
      ("a line that is not JSON", Data("not json".utf8)),
      ("an open with a field too many", Data("{\"op\":\"open\",\"signed_b64url\":\"AAAA\",\"x\":1}".utf8)),
      ("a line over 256 KiB", Data(repeating: 0x61, count: 256 * 1024 + 1000)),
    ]
    for (what, line) in lines {
      let c = try r.connect()
      c.sendLine(line)
      #expect(c.waitClosed(), "\(what): the connection ends")
      #expect(c.rawBytes == 0, "\(what): and nothing is answered")
    }
    #expect(r.launchCount == 0)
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

  @Test func aConnectionWithNoOpenIsClosedAfterAWhile() throws {
    let r = try RemoteShellRig(openWait: 0.4)
    defer { r.end() }
    let c = try r.connect()
    #expect(c.waitClosed(10))
    // one that opened is not held to it
    let d = try r.connect()
    #expect(r.opened(d))
    #expect(waitUntil(timeout: 1.5, exact: true) { d.closedByPeer } == false)  // timing-ok: a negative window; the one that opened is not closed by the peer
  }

  // MARK: ending

  @Test func closingTheConnectionKillsTheShellAndWhateverItStartedInItsGroup() throws {
    let r = try RemoteShellRig(script: "sleep 300 & echo CHILD=$!; echo SHELL=$$; exec cat")
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    #expect(waitUntil { rigPid("CHILD", in: c.text) != nil && rigPid("SHELL", in: c.text) != nil })
    let child = try #require(rigPid("CHILD", in: c.text)), shell = try #require(rigPid("SHELL", in: c.text))
    defer { for p in [child, shell] where rigAlive(p) { kill(p, SIGKILL) } }  // only if the test failed: these two are this test's own
    #expect(rigAlive(child) && rigAlive(shell) && child != shell)
    c.close()
    #expect(waitUntil { !rigAlive(shell) && !rigAlive(child) }, "the shell and its child are gone (shell \(rigAlive(shell)), child \(rigAlive(child)))")
    #expect(waitUntil { !r.host.isOpen && r.closes == ["connection"] })
  }

  @Test func aShellThatIgnoresTheHangupIsKilledTwoSecondsLaterAndItsGroupWithIt() throws {
    let r = try RemoteShellRig(script: "trap '' HUP; sleep 300 & echo CHILD=$!; echo SHELL=$$; while :; do sleep 1; done", killAfter: 0.4)
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    #expect(waitUntil { rigPid("CHILD", in: c.text) != nil && rigPid("SHELL", in: c.text) != nil })
    let child = try #require(rigPid("CHILD", in: c.text)), shell = try #require(rigPid("SHELL", in: c.text))
    defer { for p in [child, shell] where rigAlive(p) { kill(p, SIGKILL) } }
    c.close()
    #expect(waitUntil { !rigAlive(shell) && !rigAlive(child) }, "SIGKILL ended what ignored SIGHUP (shell \(rigAlive(shell)), child \(rigAlive(child)))")
  }

  @Test func theIndicatorsCloseEndsTheShellAndTheBridgeIsToldClosedAtMac() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo pid=$$\r"))
    #expect(waitUntil { rigPid("pid", in: c.text) != nil })
    let pid = try #require(rigPid("pid", in: c.text))
    r.host.closeAtMac()
    #expect(c.waitOp("closed") && c.ops("closed").last?["why"] as? String == "closed_at_mac")
    #expect(c.waitClosed() && waitUntil { !rigAlive(pid) } && waitUntil { r.closes == ["closed_at_mac"] })
  }

  @Test func aShellThatEndsByItselfIsTold() throws {
    let r = try RemoteShellRig(script: "echo bye; exit 3")
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    #expect(c.waitOp("closed"))
    #expect(c.ops("closed").last?["why"] as? String == "pane_gone")
    #expect(c.waitClosed() && waitUntil { r.closes == ["pane_gone"] })
  }

  @Test func stoppingTheHostEndsTheLiveShellAndRemovesTheSocket() throws {
    let r = try RemoteShellRig()
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo pid=$$\r"))
    #expect(waitUntil { rigPid("pid", in: c.text) != nil })
    let pid = try #require(rigPid("pid", in: c.text))
    r.host.stop()
    #expect(c.waitClosed() && waitUntil { !rigAlive(pid) })
    #expect(!FileManager.default.fileExists(atPath: r.socketPath))
    r.end()
  }

  // MARK: what a shell can make the app do

  @Test func theTerminalAnswersTheShellsQuestionsButNeverTheClipboards() throws {
    // OSC 52 asks for the clipboard (a read) and sets it; DA asks what terminal this is. `cat -v` shows what the shell is sent back.
    let r = try RemoteShellRig(script: "stty raw -echo; printf 'hello\\033]52;c;?\\007\\033]52;c;c2VjcmV0\\007\\033[c'; exec cat -v")
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    #expect(waitUntil { c.text.contains("^[[?") }, "the terminal answered the device-attributes question: \(c.text.debugDescription)")
    #expect(c.text.contains("hello"))
    // the shell's own printed bytes come back to the viewer as they are (raw ESC); what `cat -v` shows with a caret is what the terminal sent INTO the shell
    #expect(!c.text.contains("^[]52") && !c.text.contains("^G"), "no clipboard answer reached the shell: \(c.text.debugDescription)")
  }

  // MARK: nothing typed is kept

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

  @Test func theShellHasItsOwnTerminalAndItsOwnSession() throws {
    // a fresh pty (stdin is a terminal, and it is not this test's) and a session of its own, so a hangup reaches nothing else
    let r = try RemoteShellRig(script: "test -t 0 && echo tty=yes; echo pid=$$; exec cat")
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    #expect(waitUntil { c.text.contains("pid=") && c.text.contains("tty=yes") })
    #expect(getsid(0) != getsid(try #require(rigPid("pid", in: c.text))), "not this process's session")
  }
}
