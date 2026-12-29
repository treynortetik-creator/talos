import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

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

  @Test func aLinkAtTheFolderIsRefusedAndNothingLandsElsewhere() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let elsewhere = h + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: h + "/sdk-host", withDestinationPath: elsewhere)
    #expect(throws: SdkHostFacts.Failure.self) { try SdkHostFacts.writeLoginEnv(["A": "b"], talosHome: h) }
    #expect(throws: SdkHostFacts.Failure.self) { try SdkHostFacts.setSeal(ok: true, talosHome: h) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).isEmpty)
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

  private func folder(_ h: String, _ n: String) throws -> String {
    let f = h + "/" + n
    try FileManager.default.createDirectory(atPath: f, withIntermediateDirectories: true)
    return try TestTemp.real(f)
  }

  @Test func aLinkAtTheRequestsFolderIsNotFollowed() throws {
    let h = try home(); defer { try? FileManager.default.removeItem(atPath: h) }
    let f = try folder(h, "proj"), elsewhere = try folder(h, "elsewhere")
    try Data(#"{"folder":"\#(f)"}"#.utf8).write(to: URL(fileURLWithPath: elsewhere + "/" + SdkHostFacts.folderHash(f) + ".json"))
    try FileManager.default.createSymbolicLink(atPath: SdkHostFacts.requestsDir(talosHome: h), withDestinationPath: elsewhere)
    #expect(SdkHostFacts.takeRequests(talosHome: h).isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere).count == 1, "nothing was deleted through the link")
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
  }
}
