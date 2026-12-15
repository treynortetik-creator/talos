import Foundation
import SwiftTerm
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The review's findings on the first build of the remote shell, each as a test that fails without its fix: what a login shell's job control
/// leaves behind, a copy of an open that was answered `too_many`, a shell that asks the terminal questions and never reads the answers, a line
/// that is already queued behind a bad one, and the clipboard.
@Suite("Remote shell hardening", .serialized)
struct RemoteShellHardeningTests {
  // MARK: the shell's whole family dies with it

  /// An interactive login shell has job control, so each background job gets a group of its own: signalling the shell's group (and the
  /// terminal's foreground group) reaches none of them. One job ignores SIGHUP, one is `nohup`, one is a perl job whose child starts a session of its own (a job's own group leader cannot: setsid fails for it, so the child is the one that does) and whose parent waits, so the child is still under the shell.
  @Test func backgroundJobsInTheirOwnGroupsAndSessionsEndWithTheShellWhateverTheyIgnore() throws {
    let r = try RemoteShellRig(killAfter: 0.4)
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo SH=$$\r"))
    #expect(waitUntil { rigPid("SH", in: c.text) != nil })
    c.send("input", r.input(n: 2, "(trap '' HUP; exec sleep 9991) & echo BGA=$!\r"))
    c.send("input", r.input(n: 3, "nohup sleep 9992 > /dev/null 2>&1 & echo BGB=$!\r"))
    c.send("input", r.input(n: 4, "perl -e 'use POSIX; $p=fork; if($p){print qq(BGC=$p\\n); $SIG{HUP}=q(IGNORE); waitpid($p,0); exit} POSIX::setsid(); $SIG{HUP}=q(IGNORE); sleep 9993' &\r"))
    c.send("input", r.input(n: 5, "(trap '' HUP; (trap '' HUP; exec sleep 9994) & wait) & echo BGD=$!\r"))
    #expect(waitUntil { ["SH", "BGA", "BGB", "BGC", "BGD"].allSatisfy { rigPid($0, in: c.text) != nil } })
    let shell = try #require(rigPid("SH", in: c.text))
    let jobs = try ["BGA", "BGB", "BGC", "BGD"].map { try #require(rigPid($0, in: c.text)) }
    defer { for p in jobs + [shell] where rigAlive(p) { kill(p, SIGKILL) } }  // only if the test failed: these are this test's own
    #expect(waitUntil { jobs.allSatisfy(rigAlive) }, "the jobs are running")
    #expect(jobs.prefix(2).allSatisfy { getpgid($0) == $0 && getpgid($0) != getpgid(shell) }, "job control gave the jobs groups of their own: \(jobs.map { getpgid($0) }) against \(getpgid(shell))")
    #expect(waitUntil { getsid(jobs[2]) == jobs[2] }, "the perl job's child leads a session of its own")
    c.close()
    #expect(waitUntil(timeout: 8) { !rigAlive(shell) && jobs.allSatisfy { !rigAlive($0) } }, "the family is gone: shell \(rigAlive(shell)), jobs \(jobs.map(rigAlive))")  // timing-ok: HUP, then SIGKILL after the rig's 0.4 s
    #expect(waitUntil { !r.host.isOpen })
  }

  /// The shell ends by itself (`exit`; Ctrl+D is the same end). It has been reaped by the time the app is told, and what it left running must
  /// still be ended: one job is `nohup`, one ignores SIGHUP (so only the SIGKILL pass ends it).
  @Test func backgroundJobsEndWhenTheShellExitsByItself() throws {
    let r = try RemoteShellRig(killAfter: 0.4)
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo SH=$$\r"))
    #expect(waitUntil { rigPid("SH", in: c.text) != nil })
    c.send("input", r.input(n: 2, "nohup sleep 9981 > /dev/null 2>&1 & echo BGA=$!\r"))
    c.send("input", r.input(n: 3, "(trap '' HUP; exec sleep 9982 > /dev/null 2>&1) & echo BGB=$!\r"))
    #expect(waitUntil { ["SH", "BGA", "BGB"].allSatisfy { rigPid($0, in: c.text) != nil } })
    let shell = try #require(rigPid("SH", in: c.text))
    let jobs = try ["BGA", "BGB"].map { try #require(rigPid($0, in: c.text)) }
    defer { for p in jobs + [shell] where rigAlive(p) { kill(p, SIGKILL) } }  // only if the test failed: these are this test's own
    #expect(waitUntil { jobs.allSatisfy(rigAlive) }, "the jobs are running")
    c.send("input", r.input(n: 4, "exit\r"))
    #expect(c.waitOp("closed") && c.ops("closed").last?["why"] as? String == "pane_gone")
    #expect(waitUntil(timeout: 8) { !rigAlive(shell) && jobs.allSatisfy { !rigAlive($0) } }, "the family is gone: shell \(rigAlive(shell)), jobs \(jobs.map(rigAlive))")  // timing-ok: HUP, then SIGKILL after the rig's 0.4 s
    #expect(waitUntil { !r.host.isOpen })
  }

  /// A shell whose start time cannot be read could never be told from another process with its pid, so it must not run: it is killed where it
  /// was started and the open is refused.
  @Test func aShellWhoseStartTimeCannotBeReadIsKilledAndTheOpenIsRefused() throws {
    let asked = RigLines()
    let r = try RemoteShellRig(script: "exec sleep 9998", startTimeOf: { pid in asked.add(String(pid)); return 0 })
    defer { r.end() }
    let c = try r.connect()
    c.send("open", r.open())
    #expect(c.waitOp("closed") && c.ops("closed").first?["why"] as? String == "refused")
    #expect(c.waitClosed() && !r.host.isOpen && r.opened.isEmpty)
    let pid = try #require(asked.lines.first.flatMap { Int32($0) }, "the start time of the shell was asked for")
    defer { if rigAlive(pid) { kill(pid, SIGKILL) } }  // only if the test failed: the shell is this test's own
    #expect(waitUntil(timeout: 8) { !rigAlive(pid) }, "the shell that could not be signalled later is not left running")
  }

  /// A job whose HUP handler starts a child that ignores HUP and then exits: the child belongs to the shell's session and has no parent left to
  /// be found by. The SIGKILL pass looks at the session again, so it is found; it must not depend on something from the first walk surviving.
  @Test func aMemberStartedAfterTheHangUpWhoseParentExitedIsStillKilled() throws {
    let r = try RemoteShellRig(killAfter: 0.4)
    defer { r.end() }
    let file = NSTemporaryDirectory() + "talos-trs-child-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: file) }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo SH=$$\r"))
    #expect(waitUntil { rigPid("SH", in: c.text) != nil })
    c.send("input", r.input(n: 2, "perl -e '$SIG{HUP}=sub{ if(!fork){ $SIG{HUP}=q(IGNORE); open F,qq(>\(file)); print F $$; close F; exec q(sleep),q(9995) } exit }; print qq(BGE=$$\\n); sleep 9996' &\r"))
    #expect(waitUntil { rigPid("BGE", in: c.text) != nil })
    let shell = try #require(rigPid("SH", in: c.text))
    let job = try #require(rigPid("BGE", in: c.text))
    var child: pid_t = 0
    defer { for p in [child, job, shell] where p > 1 && rigAlive(p) { kill(p, SIGKILL) } }  // only if the test failed: these are this test's own
    c.close()
    #expect(waitUntil {
      child = Int32((try? String(contentsOfFile: file, encoding: .utf8)) ?? "") ?? 0
      return child > 1 && getsid(child) == shell
    }, "the HUP handler started a child in the shell's session")
    #expect(waitUntil(timeout: 8) { !rigAlive(child) && !rigAlive(job) && !rigAlive(shell) }, "the family is gone: child \(rigAlive(child)), job \(rigAlive(job)), shell \(rigAlive(shell))")
  }

  @Test func whatTheFamilyWalkTakesIsOnlyThisShellsProcesses() throws {
    // a process of the test's own that is not under the shell stays up when a shell ends
    let r = try RemoteShellRig(killAfter: 0.3)
    defer { r.end() }
    let bystander = Process()
    bystander.executableURL = URL(fileURLWithPath: "/bin/sleep")
    bystander.arguments = ["300"]
    try bystander.run()
    defer { if bystander.isRunning { bystander.terminate() } }
    let c = try r.connect()
    #expect(r.opened(c))
    c.send("input", r.input(n: 1, "echo SH=$$\r"))
    #expect(waitUntil { rigPid("SH", in: c.text) != nil })
    let shell = try #require(rigPid("SH", in: c.text))
    c.close()
    #expect(waitUntil { !rigAlive(shell) })
    // a second goes by: the SIGKILL pass has run too
    usleep(900_000)  // timing-ok: a negative check: the rig's 0.3 s SIGKILL pass has to have run before "nothing else was signalled" means anything
    #expect(bystander.isRunning, "a process that is not this shell's was not signalled")
  }

  // MARK: a copy of an open that was answered too_many

  @Test func anOpenAnsweredTooManyIsSpentAndItsCopyStartsNothingWhenTheLiveShellEnds() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let a = try r.connect()
    #expect(r.opened(a))
    let frameB = r.open()
    let b = try r.connect()
    b.send("open", frameB)
    #expect(b.waitOp("closed") && b.ops("closed").first?["why"] as? String == "too_many")
    a.send(["op": "close", "why": "closed"])
    #expect(a.waitClosed() && waitUntil { !r.host.isOpen })
    let again = try r.connect()
    again.send("open", frameB)
    #expect(again.waitOp("closed") && again.ops("closed").first?["why"] as? String == "refused", "the copy is a replay")
    #expect(r.launchCount == 1 && !r.host.isOpen, "one shell was ever started")
  }

  // MARK: a shell that never reads what the terminal answers

  /// The terminal answers each device-attributes question into the shell's input. A program that asks thousands of times and never reads
  /// fills that input; the answers must not hold the queue that also ends the shell.
  private func flooding(_ end: (RemoteShellRig, RigClient) -> Void, closedBy: String? = nil) throws {
    let r = try RemoteShellRig(
      script: "echo SHELL=$$; stty raw -echo; i=0; while [ $i -lt 3000 ]; do printf '\\033[c'; i=$((i+1)); done; echo FLOODED; exec sleep 300", killAfter: 0.3)
    defer { r.end() }
    let c = try r.connect()
    #expect(r.opened(c))
    #expect(waitUntil { rigPid("SHELL", in: c.text) != nil })
    let shell = rigPid("SHELL", in: c.text)
    // if the app is stuck (the test fails), the shell is this test's own to end: a write that waits on it stops when it is gone
    defer { if let shell, rigAlive(shell) { kill(shell, SIGKILL) } }
    #expect(waitUntil { c.text.contains("FLOODED") }, "the flood of questions was printed and the app kept going")
    end(r, c)
    #expect(waitUntil(timeout: 3, exact: true) { !r.closes.isEmpty }, "the shell ended within about three seconds: \(r.closes)")  // timing-ok: the contract's bound for an end under a flood
    if let closedBy { #expect(c.ops("closed").last?["why"] as? String == closedBy) }
  }

  @Test func closeAtTheMacEndsAShellThatNeverReadsItsAnswers() throws { try flooding({ r, _ in r.host.closeAtMac() }, closedBy: "closed_at_mac") }

  @Test func theBridgesCloseEndsAShellThatNeverReadsItsAnswers() throws { try flooding({ _, c in c.send(["op": "close", "why": "closed"]) }) }

  @Test func theTimeLimitEndsAShellThatNeverReadsItsAnswers() throws { try flooding({ r, _ in r.clock.advance(3601) }, closedBy: "max") }

  @Test func aDroppedConnectionEndsAShellThatNeverReadsItsAnswers() throws { try flooding({ _, c in c.close() }) }

  // MARK: a line already queued behind a bad one

  @Test func anOpenQueuedBehindABadLineStartsNothingAndKeepsItsId() throws {
    let r = try RemoteShellRig()
    defer { r.end() }
    let frame = r.open()
    let c = try r.connect()
    let open = try JSONSerialization.data(withJSONObject: ["op": "open", "signed_b64url": RigPhone.b64url(frame)], options: [.sortedKeys])
    c.sendLine(Data("not json\n".utf8) + open)  // two lines in one write: the second is on the queue before the first has been answered
    #expect(c.waitClosed())
    #expect(waitUntil { !r.host.isOpen })
    #expect(r.launchCount == 0 && r.opened.isEmpty && c.ops("opened").isEmpty, "nothing was started for a connection that was already told to end")
    // its id was not used up: the same frame, on a connection that is fine, starts the shell
    let next = try r.connect()
    #expect(r.opened(next, frame))
    #expect(r.launchCount == 1)
  }

  // MARK: the clipboard

  /// The shell asks the terminal to SET the clipboard (OSC 52 write). The terminal's delegate is told, answers nothing, and nothing in the
  /// module can reach a pasteboard (the module has no AppKit): what is counted here is the one place that asked.
  @Test func aClipboardWriteTheShellPrintsReachesNoPasteboard() throws {
    let q = DispatchQueue(label: "test.pty")
    let got = RigLines()
    let exited = RigLines()
    let pty = RemoteShellPty(queue: q, cols: 80, rows: 24, onOut: { _, b in got.add(String(decoding: b, as: UTF8.self)) }, onExit: { exited.add("x") })
    // raw mode and `cat -v`: whatever the terminal writes back into the shell comes out as visible text (`^[` for escape). A device-attributes
    // query goes last, so its answer (`^[[?...`) proves the way back works and everything the terminal had to say has been said.
    let script = "stty raw -echo; printf 'a\\033]52;c;c2VjcmV0\\007b\\033]52;c;?\\007c\\033]52;p;c2VjcmV0\\033\\\\d\\033[c'; exec cat -v"
    let launch = RemoteShellLaunch(
      executable: "/bin/sh", execName: "sh", args: ["-c", script], environment: ["PATH": "/usr/bin:/bin", "HOME": "/tmp", "TERM": "xterm-256color"], folder: "/tmp")
    #expect(q.sync { pty.start(launch) })
    defer { q.sync { pty.hangUp(killAfter: 0.2) } }
    #expect(waitUntil { got.lines.joined().contains("^[[?") }, "the shell printed everything and the terminal answered the attributes query: \(got.lines.joined().debugDescription)")
    #expect(q.sync { pty.replyFdIsNonBlocking }, "the descriptor the terminal's replies go to never blocks, so a shell that does not read cannot hold the queue")
    let (writes, reads) = q.sync { (pty.clipboardWrites, pty.clipboardReads) }
    #expect(writes >= 1, "a clipboard write the shell printed was handed to the delegate, which drops it: \(writes)")
    #expect(reads >= 1, "the clipboard read was asked and answered with nothing: \(reads)")
    // and what the terminal said back into the shell about it: nothing clipboard-shaped (the attributes answer came back, an OSC 52 reply did not)
    let said = got.lines.joined()
    #expect(!said.contains("^[]52") && !said.contains("^G"), "no clipboard reply was written back to the shell: \(said.debugDescription)")
    #expect(q.sync { pty.fed } > 0)
  }

  /// The pieces of the remote shell that run in the app are in files that hold no pasteboard: the module has no AppKit, and none of them names one.
  @Test func noRemoteShellSourceNamesAPasteboard() throws {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<3 { url.deleteLastPathComponent() }
    let sources = url.appending(path: "Sources")
    let names = ["NSPasteboard", "UIPasteboard", "pbcopy", "pbpaste", "NSWorkspace", "import AppKit"]
    var checked = 0
    for case let f as URL in FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil)! where f.lastPathComponent.hasPrefix("RemoteShell") && f.pathExtension == "swift" {
      let src = try String(contentsOf: f, encoding: .utf8).split(separator: "\n", omittingEmptySubsequences: false).map { line -> String in
        guard let r = line.range(of: "//") else { return String(line) }
        return String(line[..<r.lowerBound])
      }.joined(separator: "\n")
      checked += 1
      let isApp = f.path.contains("/TalosDesktop/")  // the indicator and the controller are the app's own: windows, never a pasteboard
      for n in names where !(isApp && n == "import AppKit") { #expect(!src.contains(n), "\(f.lastPathComponent) names \(n)") }
    }
    #expect(checked >= 8, "the remote shell files were read: \(checked)")
  }
}
