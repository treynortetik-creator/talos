import TalosRelayCore
import XCTest

@testable import App

/// The scan -> profile pipeline with a stubbed descriptor fetch (no network, no Keychain).
final class AddRelayFlowTests: XCTestCase {
    private let fp = String(repeating: "A", count: 43)
    private let code = "01234567890123456789012345"
    private let rid = "r_abcdefghijklmnopqrst"

    /// A non-isolated attester for the flow (the flow is a plain struct): records what it was asked.
    final class StubAttestRunner: AttestRunning, @unchecked Sendable {
        var outcome: AttestOutcome
        private(set) var calls: [(origin: URL, relayID: String, pinnedFP: String, cookie: String?, context: BridgeAttest.Context)] = []
        init(_ o: AttestOutcome) { outcome = o }
        func run(origin: URL, relayID: String, pinnedFP: String, cookie: String?, context: BridgeAttest.Context) async -> AttestOutcome {
            calls.append((origin, relayID, pinnedFP, cookie, context))
            return outcome
        }
    }

    private struct Stub: DescriptorFetching {
        var result: Result<RelayDescriptor, DescriptorFetchError>
        var seen: ((URL) -> Void)?
        func fetch(origin: URL) async throws -> RelayDescriptor { seen?(origin); return try result.get() }
    }

    private func descriptor(kind: String = "self", minApp: String = "0.0.0", id: String? = nil) throws -> RelayDescriptor {
        let json = #"{"protocol":1,"relay_version":"1.0.0","relay_id":"\#(id ?? rid)","kind":"\#(kind)","min_app":"\#(minApp)"}"#
        return try JSONDecoder().decode(RelayDescriptor.self, from: Data(json.utf8))
    }

    private func flow(_ r: Result<RelayDescriptor, DescriptorFetchError>, version: String = "1.0",
                      attest: AttestRunning = StubAttestRunner(.verdict(.pass))) -> AddRelayFlow {
        AddRelayFlow(fetcher: Stub(result: r), attester: attest, appVersion: version, now: { Date(timeIntervalSince1970: 1000) },
                     newDataStoreId: { UUID(uuidString: "00000000-0000-0000-0000-000000000001")! })
    }

    func testNoPinNeverFetches() async {
        var fetched = false
        let f = AddRelayFlow(fetcher: Stub(result: .failure(.network), seen: { _ in fetched = true }), attester: StubAttestRunner(.verdict(.pass)), appVersion: "1.0")
        _ = await f.prepare(link: "https://relay.example.com/enroll#\(code)")
        XCTAssertFalse(fetched)
    }

    func testTheRealFetcherAndAttestTransportRefusePlainHttp() async {
        do {
            _ = try await URLSessionDescriptorFetcher().fetch(origin: URL(string: "http://relay.example.com")!)
            XCTFail("http must be refused")
        } catch { XCTAssertEqual(error as? DescriptorFetchError, .badAnswer) }
        let r = await URLSessionAttestTransport().post(url: URL(string: "http://relay.example.com/api/bridge/attest")!, body: Data(), cookie: nil, timeout: 1)
        XCTAssertEqual(r, .failed)
    }

    func testPairingChecksTheMacAgainstTheQrKeyWithNoCookieAndTheDescriptorsRelayId() async throws {
        let attest = StubAttestRunner(.verdict(.pass))
        _ = try await flow(.success(descriptor()), attest: attest).prepare(link: "https://Relay.Example.com:8443/enroll#\(code)&fp=\(fp)").get()
        let call = try XCTUnwrap(attest.calls.first)
        XCTAssertEqual(call.origin.absoluteString, "https://relay.example.com:8443")
        XCTAssertEqual(call.pinnedFP, fp, "against the fingerprint in the QR, never one the relay told us")
        XCTAssertEqual(call.relayID, rid)
        XCTAssertNil(call.cookie, "no session cookie at pairing")
        XCTAssertEqual(call.context, .pair, "a key change at pairing is a fail, not a re-pin")
    }

    func testPairingRefusesAnUnreachableOrUntrustedMac() async throws {
        let outcomes: [AttestOutcome] = [
            .unreachable(.network), .verdict(.fail(.wrongFP)),
            .verdict(.repin(newFP: String(repeating: "B", count: 43))),
        ]
        for o in outcomes {
            let r = await flow(.success(try descriptor()), attest: StubAttestRunner(o)).prepare(link: "https://relay.example.com/enroll#\(code)&fp=\(fp)")
            guard case let .failure(e) = r else { return XCTFail("\(o) must not give a PendingRelay") }
            switch (o, e) {
            case (.unreachable, .macUnreachable), (.verdict, .notYourMac): break
            default: XCTFail("\(o) gave \(e)")
            }
        }
    }

    func testSaveRefusesAPendingRelayThatHasNoPass() async throws {
        let good = try await flow(.success(descriptor())).prepare(link: "https://relay.example.com/enroll#\(code)&fp=\(fp)").get()
        var unstamped = good.profile
        unstamped.lastVerifiedAt = nil
        let store = RelayStore(backing: InMemoryKeychain())
        XCTAssertThrowsError(try AddRelayFlow.save(PendingRelay(profile: unstamped, note: nil, code: code, verifiedAt: good.verifiedAt), in: store))
        var other = good.profile
        other.lastVerifiedAt = Date(timeIntervalSince1970: 5)
        XCTAssertThrowsError(try AddRelayFlow.save(PendingRelay(profile: other, note: nil, code: code, verifiedAt: good.verifiedAt), in: store))
        XCTAssertEqual(try store.list(), [], "a failed re-pair must never reach add(), which replaces the whole list")
    }
}
