import Foundation
import Testing

@testable import TalosShareCore

@Suite("A retried share carries the same Idempotency-Key")
struct ShareIdempotencyTests {

    func sendKeyed(_ payload: SharePayload, _ key: String?, via s: MockSession) async -> ShareResult {
        await ShareClient.send(payload, token: token(), relayHost: relay, session: s, idempotencyKey: key)
    }

    @Test func aRetryAfterALostReplyCarriesTheSameKey() async throws {
        let payload = SharePayload(text: "hi", note: "read later")
        var rk = ShareRetryKey()
        let lost = MockSession { _ in throw URLError(.networkConnectionLost) }
        let first = await sendKeyed(payload, rk.key(for: payload), via: lost)
        #expect(first == .network(code: URLError.networkConnectionLost.rawValue))
        let ok = try MockSession(fixture: "accepted-202")
        let second = await sendKeyed(payload, rk.key(for: payload), via: ok)
        #expect(second == .sent(shareID: "01M65E66VEB45C04FJ1PBTKRK6"))
        let a = try #require(lost.calls.first).request.value(forHTTPHeaderField: "Idempotency-Key")
        let b = try #require(ok.calls.first).request.value(forHTTPHeaderField: "Idempotency-Key")
        #expect(a != nil)
        #expect(a == b)
    }

    @Test func editingTheNoteBetweenTriesChangesTheKey() {
        var rk = ShareRetryKey()
        let one = rk.key(for: SharePayload(text: "hi", note: "read later"))
        #expect(rk.key(for: SharePayload(text: "hi", note: "read later")) == one)
        let two = rk.key(for: SharePayload(text: "hi", note: "read tonight"))
        #expect(two != one)
        #expect(rk.key(for: SharePayload(text: "hi", note: "read tonight")) == two)
        #expect(rk.key(for: SharePayload(text: "hi")) != two)  // clearing the note is an edit too
    }
}
