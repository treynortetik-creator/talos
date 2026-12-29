import BridgeGuard
import TalosRelayCore
import XCTest

@testable import App

@MainActor
final class AttestCoordinatorTests: XCTestCase {
    private let rid = "r_abcdefghijklmnopqrst"
    private let fp = String(repeating: "A", count: 43)
    private let newFp = String(repeating: "B", count: 43)
    private let t0 = Date(timeIntervalSince1970: 2_000_000)
    private var clockNow: Date!

    override func setUp() {
        super.setUp()
        clockNow = t0
    }

    private struct World {
        let store: RelayStore
        let trust: RelayTrust
        let stub: StubAttester
        let coordinator: AttestCoordinator
        let prompts: Prompts
    }

    final class Prompts { var hosts: [String] = []; var answer: RepinChoice = .decline; var hold = false; var waiting: CheckedContinuation<RepinChoice, Never>? }

    private func world(
        verified: Date? = nil, cookie: String? = nil, storeWorks: Bool = true, outcome: AttestOutcome = .verdict(.pass),
        preFailed: Bool = false
    ) throws -> World {
        let store = RelayStore(backing: InMemoryKeychain())
        let lv = verified ?? t0.addingTimeInterval(-3600)
        let profile = RelayProfile(
            id: rid, origin: URL(string: "https://mine.example.com")!, kind: .self, label: "mine.example.com", bridgeFp: fp, deviceId: "",
            dataStoreId: UUID(), addedAt: t0, lastVerifiedAt: lv, attestFailed: preFailed)!
        try store.add(profile)
        let trust = RelayTrust(.unverified(lastVerified: lv, reason: .checking), lastVerified: lv, now: { [unowned self] in clockNow })
        let stub = StubAttester(outcome)
        let prompts = Prompts()
        let coordinator = AttestCoordinator(
            profile: profile, trust: trust, runner: stub, cookie: { cookie }, store: { storeWorks ? store : nil },
            confirmRepin: { host, _ in
                prompts.hosts.append(host)
                if prompts.hold { return await withCheckedContinuation { prompts.waiting = $0 } }
                return prompts.answer
            },
            now: { [unowned self] in clockNow }, changed: {}, remove: {},
            pause: { _ in }, scheduleRetry: { _, _ in {} })   // no second to wait, no timer to run
        return World(store: store, trust: trust, stub: stub, coordinator: coordinator, prompts: prompts)
    }

    func testARepinAsksWithTheHostAndNothingChangesUntilTheOwnerAccepts() async throws {
        let w = try world(outcome: .verdict(.pass))
        w.stub.outcomes = [.verdict(.repin(newFP: newFp))]
        w.prompts.hold = true
        let running = Task { await w.coordinator.run(.launch) }
        for _ in 0..<5000 where w.prompts.waiting == nil { await Task.yield() }
        try XCTUnwrap(w.prompts.waiting, "the confirm was never asked")
        XCTAssertEqual(w.prompts.hosts, ["mine.example.com"], "the confirm shows the host")
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0.addingTimeInterval(-3600), reason: .keyChanged), "not a pass while the question is up")
        XCTAssertEqual(try w.store.active()?.bridgeFp, fp, "nothing is saved before the owner accepts")
        XCTAssertFalse(w.trust.state.allowsNativeFeatures)
        // The owner takes an hour to decide: the answer the key change came with is that old.
        clockNow = t0.addingTimeInterval(3600)
        w.prompts.waiting?.resume(returning: .accept)
        await running.value
        XCTAssertEqual(w.stub.calls.count, 2, "accepting runs a FRESH check against the new key")
        XCTAssertEqual(w.stub.calls.last?.pinnedFP, newFp)
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(try w.store.active()?.bridgeFp, newFp, "on accept the stored fp moves")
        XCTAssertEqual(w.coordinator.profile.bridgeFp, newFp)
        XCTAssertEqual(w.trust.lastVerifiedAt, t0.addingTimeInterval(3600), "stamped when the fresh check passed, not when the old answer came")
        XCTAssertEqual(try w.store.active()?.lastVerifiedAt, t0.addingTimeInterval(3600))
    }

    func testAcceptingIsNotAPassUntilTheFreshCheckPasses() async throws {
        for (fresh, reason) in [(AttestOutcome.unreachable(.macOffline), UnverifiedReason.macOffline), (.unreachable(.network), .network)] {
            let w = try world(outcome: fresh)
            w.stub.outcomes = [.verdict(.repin(newFP: newFp))]
            w.prompts.answer = .accept
            clockNow = t0
            await w.coordinator.run(.launch)
            XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0.addingTimeInterval(-3600), reason: reason), "an old answer is never stamped as a pass")
            XCTAssertEqual(try w.store.active()?.bridgeFp, newFp, "the new key is saved")
            XCTAssertEqual(try w.store.active()?.lastVerifiedAt, t0.addingTimeInterval(-3600), "and the verified time did not move")
        }
        let w = try world(outcome: .verdict(.fail(.badSig)))
        w.stub.outcomes = [.verdict(.repin(newFP: newFp))]
        w.prompts.answer = .accept
        await w.coordinator.run(.launch)
        XCTAssertEqual(w.trust.state, .failed(reason: "bad_sig"), "a fresh check that fails is a fail")
    }

    func testAFailIsSavedOnThePairingAndAPassClearsIt() async throws {
        let w = try world(outcome: .verdict(.fail(.wrongFP)))
        await w.coordinator.run(.launch)
        XCTAssertEqual(try w.store.active()?.attestFailed, true, "quick-act reads this from the shared Keychain")
        XCTAssertEqual(try w.store.active()?.lastVerifiedAt, t0.addingTimeInterval(-3600), "a fail keeps the time")
        // A later launch (a new coordinator on the same stored pairing) that passes clears the flag and renews the time.
        let again = try world(outcome: .verdict(.pass), preFailed: true)
        XCTAssertEqual(try again.store.active()?.attestFailed, true)
        await again.coordinator.run(.launch)
        XCTAssertEqual(try again.store.active()?.attestFailed, false)
        XCTAssertEqual(try again.store.active()?.lastVerifiedAt, t0)
        let silent = try world(outcome: .unreachable(.macOffline), preFailed: true)
        await silent.coordinator.run(.launch)
        XCTAssertEqual(try silent.store.active()?.attestFailed, true, "an unanswered check does not clear a failure")
    }

    func testDeclineLeavesItUnverifiedAndTheOldKeyPinned() async throws {
        let w = try world(outcome: .verdict(.repin(newFP: newFp)))
        w.prompts.answer = .decline
        await w.coordinator.run(.launch)
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0.addingTimeInterval(-3600), reason: .keyChanged))
        XCTAssertEqual(try w.store.active()?.bridgeFp, fp)
        XCTAssertEqual(w.coordinator.profile.bridgeFp, fp)
        XCTAssertEqual(try w.store.active()?.lastVerifiedAt, t0.addingTimeInterval(-3600), "a decline never counts as a verified time")
    }

    func testAcceptThatCannotBeSavedIsNotAPass() async throws {
        let w = try world(storeWorks: false, outcome: .verdict(.repin(newFP: newFp)))
        w.prompts.answer = .accept
        await w.coordinator.run(.launch)
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0.addingTimeInterval(-3600), reason: .saveFailed))
        XCTAssertEqual(w.coordinator.profile.bridgeFp, fp, "the old key stays pinned")
    }
}

final class PairedSessionCookieTests: XCTestCase {
    private let origin = URL(string: "https://mine.example.com")!

    private func cookie(_ name: String = "__Host-talos_s", value: String = "tok123", domain: String = "mine.example.com", path: String = "/", secure: Bool = true) -> HTTPCookie {
        var p: [HTTPCookiePropertyKey: Any] = [.name: name, .value: value, .domain: domain, .path: path]
        if secure { p[.secure] = "TRUE" }
        return HTTPCookie(properties: p)!
    }

    func testTheRightCookieIsSentAsOneHeader() {
        XCTAssertEqual(PairedSessionCookie.header(from: [cookie()], origin: origin), "__Host-talos_s=tok123")
    }

    func testNothingElseIsEverSent() {
        let wrong: [HTTPCookie] = [
            cookie("other"), cookie(domain: "evil.example.com"), cookie(domain: ".mine.example.com"), cookie(domain: "example.com"),
            cookie(path: "/app"), cookie(secure: false), cookie(value: "a;b"), cookie(value: "a b"),
        ]
        for c in wrong { XCTAssertNil(PairedSessionCookie.header(from: [c], origin: origin), "\(c.name) \(c.domain) \(c.path) \(c.isSecure)") }
        XCTAssertNil(PairedSessionCookie.header(from: [cookie()], origin: URL(string: "http://mine.example.com")!), "never over http")
        XCTAssertNil(PairedSessionCookie.header(from: [], origin: origin), "no cookie, no header")
        XCTAssertEqual(PairedSessionCookie.header(from: wrong + [cookie(value: "good")], origin: origin), "__Host-talos_s=good")
    }
}
