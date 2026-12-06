import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The facts the Mac app hands the bridge's SDK host (SdkHostFacts): login env, sandbox block, seal flag. Throwaway homes only.
@Suite(.serialized) struct SdkHostFactsTests {
  private func home() throws -> String {
    let made = (TestTemp.base as NSString).appendingPathComponent("talos-sdkhost-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: made, withIntermediateDirectories: true)
    return try TestTemp.real(made)
  }
  private func pieces() -> OsSandbox.Pieces {
    .init(
      sandbox: ["enabled": true, "filesystem": ["denyWrite": ["/home/alex/.config/talos/app/config.json"]]],
      env: ["GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "core.excludesFile", "GIT_CONFIG_VALUE_0": "/x/e", "TMPDIR": "/home/alex/agent/.cache/tmp"],
      excludesPath: "/x/e", excludesLines: [".claude/"])
  }
  private func mode(_ p: String) -> mode_t { var st = stat(); lstat(p, &st); return st.st_mode & 0o777 }

  @Test func loginEnvIsSortedJsonAtMode0600() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try SdkHostFacts.writeLoginEnv(["PATH": "/usr/bin", "HOME": "/home/alex"], talosHome: h)
    let p = SdkHostFacts.loginEnvPath(talosHome: h)
    #expect(p == h + "/sdk-host/login-env.json")
    #expect(try String(contentsOfFile: p, encoding: .utf8) == #"{"HOME":"/home/alex","PATH":"/usr/bin"}"#)
    #expect(mode(p) == 0o600)
  }

  private let main = SdkHostFacts.Folder(path: "/home/alex/agent", isMain: true)
  private let other = SdkHostFacts.Folder(path: "/home/alex/proj")
  private func profile(_ h: String, _ f: SdkHostFacts.Folder) -> String? { try? String(contentsOfFile: SdkHostFacts.profilePath(talosHome: h, folder: f.path), encoding: .utf8) }
  private func exists(_ p: String) -> Bool { FileManager.default.fileExists(atPath: p) }

  @Test func theFolderHashIsTheFirst16HexOfTheSha256OfTheRealPath() {
    // `printf %s /home/alex/agent | shasum -a 256`, first 16 hex digits
    #expect(SdkHostFacts.folderHash("/home/alex/agent") == "1c73dcafb9a8d548")
    #expect(SdkHostFacts.folderHash("/home/alex/agent") != SdkHostFacts.folderHash("/home/alex/proj"))
    #expect(SdkHostFacts.profilePath(talosHome: "/t", folder: "/x") == "/t/sdk-host/sandbox/\(SdkHostFacts.folderHash("/x")).json")
  }

  @Test func eachFolderGetsItsOwnFileWithTheFolderAndTheBlock() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try SdkHostFacts.writeProfile(.on(pieces()), folder: main.path, talosHome: h)
    let p = SdkHostFacts.profilePath(talosHome: h, folder: main.path)
    #expect(try String(contentsOfFile: p, encoding: .utf8) == OsSandbox.canonical(["folder": main.path, "sandbox": pieces().sandbox, "env": pieces().env] as [String: Any]))
    #expect(mode(p) == 0o644)
    #expect(!exists(SdkHostFacts.profilePath(talosHome: h, folder: other.path)))
  }

  @Test func offWritesTheExplicitOffBlockPerFolderOverAnEarlierOnBlock() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try SdkHostFacts.writeProfile(.on(pieces()), folder: main.path, talosHome: h)
    try SdkHostFacts.writeProfile(.off, folder: main.path, talosHome: h)
    #expect(try String(contentsOfFile: SdkHostFacts.profilePath(talosHome: h, folder: main.path), encoding: .utf8) == #"{"env":{},"folder":"/home/alex/agent","sandbox":{"enabled":false}}"#)
  }

  @Test func aRefusedFolderGetsNoFileAndOthersKeepTheirs() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let o = SdkHostFacts.publish(talosHome: h, loginEnv: ["A": "b"], folders: [(main, .on(pieces())), (other, .on(pieces()))], hookProblem: nil)
    #expect(o.problems.isEmpty && o.withheld == nil)
    let r = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .on(pieces())), (other, .refused("two names"))], hookProblem: nil)
    #expect(profile(h, main) != nil)
    #expect(profile(h, other) == nil, "a refused folder gets no file")
    #expect(r.withheld == nil, "another folder's refusal leaves the seal")
    #expect(r.notes.first?.contains("/home/alex/proj") == true && r.notes.first?.contains("two names") == true, "\(r.notes)")
    #expect(try String(contentsOfFile: SdkHostFacts.whyPath(talosHome: h, folder: other.path), encoding: .utf8) == "two names\n", "the folder's own reason is in why/<h>")
    #expect(!exists(SdkHostFacts.sealWhyPath(talosHome: h)), "the seal is not withheld: no _seal")
    // the cause clears: the file goes
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .on(pieces())), (other, .on(pieces()))], hookProblem: nil)
    #expect(!exists(SdkHostFacts.whyPath(talosHome: h, folder: other.path)))
    #expect(exists(SdkHostFacts.sealPath(talosHome: h)))
  }

  @Test func aRefusedMainFolderWithholdsTheSealAndHasNoFile() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .on(pieces()))], hookProblem: nil)
    let r = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .refused("a protected file has two names"))], hookProblem: nil)
    #expect(profile(h, main) == nil && !exists(SdkHostFacts.sealPath(talosHome: h)))
    #expect(r.withheld?.contains("a protected file has two names") == true)
  }

  @Test func filesForFoldersNoLongerListedAreRemoved() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off), (other, .off)], hookProblem: nil)
    #expect(profile(h, other) != nil)
    // the earlier contract's single file and an unrelated file in the folder
    try Data("{}".utf8).write(to: URL(fileURLWithPath: SdkHostFacts.dir(talosHome: h) + "/sandbox-profile.json"))
    try Data("keep".utf8).write(to: URL(fileURLWithPath: SdkHostFacts.sandboxDir(talosHome: h) + "/.writing.tmp"))
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: nil)
    #expect(profile(h, other) == nil, "stale")
    #expect(profile(h, main) != nil)
    #expect(!exists(SdkHostFacts.dir(talosHome: h) + "/sandbox-profile.json"))
    #expect(exists(SdkHostFacts.sandboxDir(talosHome: h) + "/.writing.tmp"), "only files named like a profile are touched")
  }

  @Test func aLinkAtTheSandboxFolderIsRefusedAndNothingLandsElsewhere() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let elsewhere = h + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: SdkHostFacts.dir(talosHome: h), withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: SdkHostFacts.sandboxDir(talosHome: h), withDestinationPath: elsewhere)
    let o = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: nil)
    #expect(!o.problems.isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).isEmpty)
    #expect(!exists(SdkHostFacts.sealPath(talosHome: h)))
  }

  @Test func everySealCheckRewritesTheTimestamp() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: nil, now: Date(timeIntervalSince1970: 1_700_000_000))
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: nil, now: Date(timeIntervalSince1970: 1_700_000_090))
    #expect(try String(contentsOfFile: SdkHostFacts.sealPath(talosHome: h), encoding: .utf8) == "ok 1700000090\n")
  }

  @Test func sealFlagIsWrittenWhenOkAndRemovedWhenNot() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let p = SdkHostFacts.sealPath(talosHome: h)
    try SdkHostFacts.setSeal(ok: true, talosHome: h, now: Date(timeIntervalSince1970: 1_700_000_000))
    #expect(try String(contentsOfFile: p, encoding: .utf8) == "ok 1700000000\n")
    try SdkHostFacts.setSeal(ok: false, talosHome: h)
    #expect(!FileManager.default.fileExists(atPath: p))
    try SdkHostFacts.setSeal(ok: false, talosHome: h)  // already gone: fine
  }

  @Test func aLinkAtTheFolderIsRefusedAndNothingLandsElsewhere() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let elsewhere = h + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: h + "/sdk-host", withDestinationPath: elsewhere)
    #expect(throws: SdkHostFacts.Failure.self) { try SdkHostFacts.writeLoginEnv(["A": "b"], talosHome: h) }
    #expect(throws: SdkHostFacts.Failure.self) { try SdkHostFacts.setSeal(ok: true, talosHome: h) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).isEmpty)
  }

  @Test func aFailedWriteLeavesNoSealFlag() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try SdkHostFacts.setSeal(ok: true, talosHome: h)
    // a login env that cannot be written (the file is a directory) fails the publish and takes the flag away
    try FileManager.default.createDirectory(atPath: SdkHostFacts.loginEnvPath(talosHome: h) + "/x", withIntermediateDirectories: true)
    let problems = SdkHostFacts.publish(talosHome: h, loginEnv: ["A": "b"], folders: [(main, .on(pieces()))], hookProblem: nil).problems
    #expect(!problems.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: SdkHostFacts.sealPath(talosHome: h)))
  }

  @Test func publishWritesAllThreeThenDropsTheSealWhenItFails() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    #expect(SdkHostFacts.publish(talosHome: h, loginEnv: ["A": "b"], folders: [(main, .on(pieces()))], hookProblem: nil).problems.isEmpty)
    for p in [SdkHostFacts.loginEnvPath(talosHome: h), SdkHostFacts.profilePath(talosHome: h, folder: main.path), SdkHostFacts.sealPath(talosHome: h)] {
      #expect(FileManager.default.fileExists(atPath: p))
    }
    #expect(SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: "bad signature").problems.isEmpty)
    #expect(FileManager.default.fileExists(atPath: SdkHostFacts.loginEnvPath(talosHome: h)))  // kept: the login env is not read again
    #expect(FileManager.default.fileExists(atPath: SdkHostFacts.profilePath(talosHome: h, folder: main.path)))  // off is written, never absent
    #expect(!FileManager.default.fileExists(atPath: SdkHostFacts.sealPath(talosHome: h)))
  }

  @Test func theFolderIsProtectedFromSessions() {
    #expect(OsSandbox.denyWriteNames.contains("sdk-host"))
    #expect(OsSandbox.denyWriteNames.contains("sdk-host-requests"), "the bridge's request folder too: the bridge writes it from outside the sandbox")
  }

  @Test func refreshMapsSwitchPrepareAndHookToTheFiles() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    func exists(_ p: String) -> Bool { FileManager.default.fileExists(atPath: p) }
    let prof = SdkHostFacts.profilePath(talosHome: h, folder: main.path), seal = SdkHostFacts.sealPath(talosHome: h)
    // switch off: prepare is never asked, the off block and the flag are there
    #expect(SdkHostFacts.refresh(talosHome: h, loginEnv: ["A": "b"], lockOn: false, folders: [main], prepare: { _ in Issue.record("asked"); return .refused("x") }, hookProblem: nil, excludes: { _ in }).problems.isEmpty)
    #expect(try String(contentsOfFile: prof, encoding: .utf8) == #"{"env":{},"folder":"/home/alex/agent","sandbox":{"enabled":false}}"#)
    #expect(exists(seal))
    // on and ready: the block
    _ = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: true, folders: [main], prepare: { _ in .ready(pieces()) }, hookProblem: nil, excludes: { _ in })
    #expect(try String(contentsOfFile: prof, encoding: .utf8) == OsSandbox.canonical(["folder": main.path, "sandbox": pieces().sandbox, "env": pieces().env] as [String: Any]))
    // the hook fails: the profile stays, the flag goes
    _ = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: true, folders: [main], prepare: { _ in .ready(pieces()) }, hookProblem: "bad signature", excludes: { _ in })
    #expect(exists(prof) && !exists(seal))
    // switch off again: the refusal is never asked
    _ = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: false, folders: [main], prepare: { _ in .refused("x") }, hookProblem: nil, excludes: { _ in })
    #expect(exists(seal))
    _ = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: true, folders: [SdkHostFacts.Folder(path: "/home/alex/agent", isMain: true)], prepare: { _ in .refused("a protected file has two names") }, hookProblem: nil, excludes: { _ in })
    #expect(!exists(prof) && !exists(seal))
  }

  // MARK: R1-6, the reason the seal is withheld

  private func why(_ h: String) -> String? { try? String(contentsOfFile: SdkHostFacts.sealWhyPath(talosHome: h), encoding: .utf8) }

  @Test func theWhyFileHoldsTheHookReasonOnOneLineAndGoesWhenTheSealIsOk() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let o = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: false, folders: [main], prepare: { _ in .refused("x") }, hookProblem: "the app's signature\ndoes not check out")
    #expect(o.withheld == "the app's signature\ndoes not check out")
    #expect(why(h) == "the app's signature does not check out\n", "one line: \(String(describing: why(h)))")
    #expect(!FileManager.default.fileExists(atPath: SdkHostFacts.sealPath(talosHome: h)))
    let ok = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: false, folders: [main], prepare: { _ in .refused("x") }, hookProblem: nil)
    #expect(ok.withheld == nil)
    #expect(why(h) == nil, "removed when the seal is ok")
    #expect(FileManager.default.fileExists(atPath: SdkHostFacts.sealPath(talosHome: h)))
  }

  @Test func aRefusalIsTheReasonWhenTheHookIsFine() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let o = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: true, folders: [SdkHostFacts.Folder(path: "/home/alex/agent", isMain: true)], prepare: { _ in .refused("a protected file has two names") }, hookProblem: nil)
    #expect(o.withheld?.contains("a protected file has two names") == true, "\(String(describing: o.withheld))")
    #expect(why(h)?.contains("a protected file has two names") == true)
    #expect(why(h)?.filter { $0 == "\n" }.count == 1)
    #expect(try String(contentsOfFile: SdkHostFacts.whyPath(talosHome: h, folder: "/home/alex/agent"), encoding: .utf8) == "a protected file has two names\n")
  }

  @Test func aLongReasonIsCut() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    _ = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: false, folders: [main], prepare: { _ in .refused("x") }, hookProblem: String(repeating: "word ", count: 200))
    #expect((why(h) ?? "").count <= 302)
  }

  @Test func aLinkAtTheWhyFileIsNotFollowed() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try FileManager.default.createDirectory(atPath: SdkHostFacts.whyDir(talosHome: h), withIntermediateDirectories: true)
    let target = h + "/elsewhere.txt"
    try FileManager.default.createSymbolicLink(atPath: SdkHostFacts.sealWhyPath(talosHome: h), withDestinationPath: target)
    let o = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: false, folders: [main], prepare: { _ in .refused("x") }, hookProblem: "bad")
    #expect(!o.problems.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: target))
  }

  @Test func theAuditHearsAReasonOnceAndAgainOnlyWhenItChanges() {
    var r = SdkHostFacts.Reported()
    let bad = SdkHostFacts.Outcome(problems: [], withheld: "bad signature")
    #expect(r.lines(bad).map(\.event) == ["sdk_host_seal_withheld"])
    for _ in 0..<5 { #expect(r.lines(bad).isEmpty, "the same reason every 10 s is not told again") }
    #expect(r.lines(.init(problems: [], withheld: "no python3")).map(\.why) == ["no python3"])
    #expect(r.lines(.init()).map(\.event) == ["sdk_host_seal_restored"])
    #expect(r.lines(.init()).isEmpty)
  }

  @Test func aWriteFailureIsToldOncePerChange() {
    var r = SdkHostFacts.Reported()
    let o = SdkHostFacts.Outcome(problems: ["login-env: boom"], withheld: "a fact could not be written: login-env: boom")
    #expect(r.lines(o).map(\.event) == ["sdk_host_seal_withheld", "sdk_host_facts_failed"])
    #expect(r.lines(o).isEmpty)
    #expect(r.lines(o).isEmpty)
    #expect(r.lines(.init(problems: ["seal: x"], withheld: o.withheld)).map(\.why) == ["seal: x"])
  }

  // MARK: R1-2, requests from the bridge

  private func request(_ h: String, name: String, _ text: String) throws {
    let d = SdkHostFacts.requestsDir(talosHome: h)
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    try Data(text.utf8).write(to: URL(fileURLWithPath: d + "/" + name))
  }
  private func folder(_ h: String, _ n: String) throws -> String {
    let f = h + "/" + n
    try FileManager.default.createDirectory(atPath: f, withIntermediateDirectories: true)
    return try TestTemp.real(f)
  }

  @Test func aRequestNamesAFolderAndIsDeletedOnceTaken() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let f = try folder(h, "proj")
    try request(h, name: SdkHostFacts.folderHash(f) + ".json", #"{"folder":"\#(f)"}"#)
    #expect(SdkHostFacts.takeRequests(talosHome: h) == [f])
    #expect(try FileManager.default.contentsOfDirectory(atPath: SdkHostFacts.requestsDir(talosHome: h)).isEmpty)
    #expect(SdkHostFacts.takeRequests(talosHome: h).isEmpty)
  }

  @Test func aRequestCanOnlyAskNothingInItButTheFolderIsUsed() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let f = try folder(h, "proj")
    try request(h, name: SdkHostFacts.folderHash(f) + ".json", #"{"folder":"\#(f)","sandbox":{"enabled":false},"seal":"ok"}"#)
    #expect(SdkHostFacts.takeRequests(talosHome: h) == [f], "the folder is all that comes out of a request: no block is taken from it")
  }

  @Test func badRequestsAreIgnoredAndRemoved() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let f = try folder(h, "proj"), g = try folder(h, "other")
    let ok = SdkHostFacts.folderHash(f) + ".json"
    try request(h, name: SdkHostFacts.folderHash(g) + ".json", #"{"folder":"\#(f)"}"#)  // the hash is another folder's
    try request(h, name: "0123456789abcdef.json", "{not json")
    try request(h, name: "0123456789abcde0.json", #"{"folder":"relative/dir"}"#)
    try request(h, name: "0123456789abcde1.json", #"{"folder":42}"#)
    try request(h, name: "notahash.json", #"{"folder":"\#(f)"}"#)
    let missing = h + "/missing"
    try request(h, name: SdkHostFacts.folderHash(missing) + ".json", #"{"folder":"\#(missing)"}"#)  // not a folder
    try FileManager.default.createSymbolicLink(atPath: h + "/linked", withDestinationPath: f)
    try request(h, name: SdkHostFacts.folderHash(h + "/linked") + ".json", #"{"folder":"\#(h)/linked"}"#)  // a link: not its real path
    try request(h, name: "ffffffffffffffff.json", String(repeating: " ", count: 5000) + #"{"folder":"\#(f)"}"#)  // too big
    #expect(SdkHostFacts.takeRequests(talosHome: h, limit: 20).isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: SdkHostFacts.requestsDir(talosHome: h)).filter { $0 != ok }.isEmpty, "all taken in and removed")
  }

  @Test func aWriteInProgressIsLeftAlone() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try request(h, name: ".0123456789abcdef.json.tmp", "{")
    #expect(SdkHostFacts.takeRequests(talosHome: h).isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: SdkHostFacts.requestsDir(talosHome: h)) == [".0123456789abcdef.json.tmp"])
  }

  @Test func aLinkAtTheRequestsFolderIsNotFollowed() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let f = try folder(h, "proj"), elsewhere = try folder(h, "elsewhere")
    try Data(#"{"folder":"\#(f)"}"#.utf8).write(to: URL(fileURLWithPath: elsewhere + "/" + SdkHostFacts.folderHash(f) + ".json"))
    try FileManager.default.createSymbolicLink(atPath: SdkHostFacts.requestsDir(talosHome: h), withDestinationPath: elsewhere)
    #expect(SdkHostFacts.takeRequests(talosHome: h).isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).count == 1, "nothing was deleted through the link")
  }

  @Test func atMostEightRequestsAreTakenInOneLook() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    for i in 0..<12 {
      let f = try folder(h, "p\(i)")
      try request(h, name: SdkHostFacts.folderHash(f) + ".json", #"{"folder":"\#(f)"}"#)
    }
    #expect(SdkHostFacts.takeRequests(talosHome: h).count <= 8)
    #expect(try FileManager.default.contentsOfDirectory(atPath: SdkHostFacts.requestsDir(talosHome: h)).count >= 4)
  }

  // MARK: R2-1, the seal write and a withdraw exclude each other

  @Test func aWithdrawBetweenTheStartOfAPublishAndTheSealWriteLeavesNoSeal() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let lock = NSLock()
    var withdrawn = false
    func withdraw() { lock.withLock { withdrawn = true; unlink(SdkHostFacts.sealPath(talosHome: h)) } }
    _ = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: nil)
    #expect(exists(SdkHostFacts.sealPath(talosHome: h)))
    let gate = SdkHostFacts.SealGate(exclusive: { body in lock.withLock { body(withdrawn) } }, beforeSeal: { withdraw() })
    let o = SdkHostFacts.publish(talosHome: h, loginEnv: nil, folders: [(main, .off)], hookProblem: nil, seal: gate)
    #expect(!exists(SdkHostFacts.sealPath(talosHome: h)), "the quit came first: the check does not write the flag back")
    #expect(o.problems.isEmpty)
  }

  // MARK: v3.1, the env and the excludes file

  @Test func theProfileCarriesTheFoldersEnvAndOffCarriesAnEmptyOne() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    try SdkHostFacts.writeProfile(.on(pieces()), folder: main.path, talosHome: h)
    let o = try #require(SettingsJSON.object(Data((profile(h, main) ?? "").utf8)))
    #expect(o["env"] as? [String: String] == pieces().env, "exactly Pieces.env: the cache dirs and the git excludes entries")
    try SdkHostFacts.writeProfile(.off, folder: main.path, talosHome: h)
    #expect((try #require(SettingsJSON.object(Data((profile(h, main) ?? "").utf8))))["env"] as? [String: String] == [:])
  }

  @Test func eachReadyFolderGetsTheExcludesFileWrittenAndAFailureRefusesIt() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    var written: [String] = []
    let o = SdkHostFacts.refresh(
      talosHome: h, loginEnv: nil, lockOn: true, folders: [main, other], prepare: { _ in .ready(pieces()) }, hookProblem: nil,
      excludes: { written.append($0.excludesPath) })
    #expect(o.withheld == nil && written == ["/x/e", "/x/e"], "\(written)")
    // a folder whose excludes file cannot be written is refused, as a CLI start is: no profile for it
    struct Boom: Error {}
    let r = SdkHostFacts.refresh(
      talosHome: h, loginEnv: nil, lockOn: true, folders: [main, other], prepare: { _ in .ready(pieces()) }, hookProblem: nil,
      excludes: { _ in throw Boom() })
    #expect(profile(h, main) == nil && profile(h, other) == nil)
    #expect(r.withheld != nil, "Main's folder is refused: the seal goes")
    // off: never asked
    _ = SdkHostFacts.refresh(talosHome: h, loginEnv: nil, lockOn: false, folders: [main], prepare: { _ in .ready(pieces()) }, hookProblem: nil, excludes: { _ in Issue.record("asked") })
  }

  /// The bridge's allowlist for the profile's `env` (the handoff note, CHANGED 17:15): the 8 cache keys with <folder>/.cache/<dir>, GIT_CONFIG_COUNT = n+1,
  /// and GIT_CONFIG_KEY_n / VALUE_n for the one index n. Nothing else can be in what OsSandbox builds, for any n.
  @Test func everyKeyTheProfileEnvCanHoldIsOnTheBridgesAllowlist() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let f = try folder(h, "proj")
    #expect(OsSandbox.cacheEnv.count == 8)
    for n in [0, 1, 3] {
      var input = OsSandbox.Input(talosHome: h, userHome: h, folder: f, claudeDir: h + "/.claude")
      input.gitConfigCount = n
      let env = try OsSandbox.settings(input).env
      var allowed: [String: String] = [:]
      for (k, dir) in OsSandbox.cacheEnv { allowed[k] = "\(f)/.cache/\(dir)" }
      allowed["GIT_CONFIG_COUNT"] = String(n + 1)
      allowed["GIT_CONFIG_KEY_\(n)"] = "core.excludesFile"
      allowed["GIT_CONFIG_VALUE_\(n)"] = h + "/sandbox/gitignore"
      #expect(env == allowed, "n=\(n): \(env)")
    }
  }
}
