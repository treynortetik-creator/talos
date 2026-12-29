import Foundation
import Testing

@testable import TalosShareCore

@Suite("ShareClient against recorded relay responses")
struct ShareClientFixtureTests {
    func send(_ fixture: String, payload: SharePayload = SharePayload(text: "hi"), scopes: Set<ShareScope> = [.text]) async throws
        -> (ShareResult, MockSession)
    {
        let s = try MockSession(fixture: fixture)
        return (await ShareClient.send(payload, token: token(scopes), relayHost: relay, session: s), s)
    }

    @Test func accepted202IsSentAsOnePostWithTheBearerAndNoCookies() async throws {
        let (r, s) = try await send("accepted-202", payload: SharePayload(text: "hi", note: "n"))
        #expect(r == .sent(shareID: "01M65E66VEB45C04FJ1PBTKRK6"))
        #expect(s.calls.count == 1)
        let c = try #require(s.calls.first)
        #expect(c.request.httpMethod == "POST")
        #expect(c.request.url?.absoluteString == "https://relay.example.com/api/share")
        #expect(c.request.value(forHTTPHeaderField: "Authorization") == "Bearer \(goodSecret)")
        let ct = try #require(c.request.value(forHTTPHeaderField: "Content-Type"))
        #expect(ct.hasPrefix("multipart/form-data; boundary="))
        #expect(!c.request.url!.absoluteString.contains("talos_share"))
        #expect(c.request.httpBody == nil)  // streamed from a file, never held in memory
        #expect(c.request.timeoutInterval <= 60)
        #expect(c.request.httpShouldHandleCookies == false)
        #expect(String(decoding: c.body, as: UTF8.self).contains("name=\"note\""))
    }

    @Test func theBodyTempFileIsGoneAfterAFailureToo() async throws {
        let s = MockSession { _ in throw URLError(.notConnectedToInternet) }
        _ = await ShareClient.send(SharePayload(text: "x"), token: token(), relayHost: relay, session: s)
        #expect(!FileManager.default.fileExists(atPath: try #require(s.calls.first).bodyPath))
    }
}

@Suite("ShareClient local refusals")
struct ShareClientRefusalTests {
    func send(_ p: SharePayload, scopes: Set<ShareScope> = [.text], host: URL = relay, loopback: Bool = false) async -> (ShareResult, MockSession) {
        let s = MockSession { req in
            (Data(#"{"share_id":"x"}"#.utf8), HTTPURLResponse(url: req.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!)
        }
        return (await ShareClient.send(p, token: token(scopes), relayHost: host, session: s, allowLoopbackHTTP: loopback), s)
    }

    @Test func fileWithoutTheFilesScopeNeverLeavesThePhone() async throws {
        let d = try scratch(); defer { try? FileManager.default.removeItem(at: d) }
        let f = ShareFile(url: try makeFile(d, bytes: 4), filename: "a.png", mimeType: "image/png")
        let (r, s) = await send(SharePayload(files: [f]))
        #expect(r == .refused(.filesNotAllowed))
        #expect(s.calls.isEmpty)
        let (long, s1) = await send(SharePayload(text: "x", note: String(repeating: "n", count: 4_001)))
        #expect(long == .refused(.fieldTooLong(.note)))
        #expect(s1.calls.isEmpty)
    }

    @Test func httpRelayIsRefusedInProduction() async {
        for h in ["http://relay.example.com", "http://127.0.0.1:8080", "ftp://relay.example.com", "relay.example.com"] {
            let (r, s) = await send(SharePayload(text: "x"), host: URL(string: h)!)
            #expect(r == .refused(.insecureRelay), "\(h)")
            #expect(s.calls.isEmpty)
        }
    }

    @Test func relayHostMustBeBareOrigin() async {
        for h in ["https://u:p" + "@relay.example.com", "https://relay.example.com/x", "https://relay.example.com/?a=1", "https://relay.example.com/#f", "https://"] {
            guard let u = URL(string: h) else { continue }
            let (r, s) = await send(SharePayload(text: "x"), host: u)
            #expect(r == .refused(.badRelay), "\(h)")
            #expect(s.calls.isEmpty)
        }
        let (ok, _) = await send(SharePayload(text: "x"), host: URL(string: "https://relay.example.com/")!)
        #expect(ok == .sent(shareID: "x"))
        let (port, _) = await send(SharePayload(text: "x"), host: URL(string: "https://relay.example.com:8443")!)
        #expect(port == .sent(shareID: "x"))
    }
}

@Suite("The token stays secret")
struct TokenSecrecyTests {

    @Test func aRelayThatEchoesTheTokenBackIsNotRepeated() async {
        let echo = MockSession { req in
            let t = req.value(forHTTPHeaderField: "Authorization") ?? ""
            return (Data(#"{"error":"\#(t)","message":"\#(t)"}"#.utf8), HTTPURLResponse(url: req.url!, statusCode: 400, httpVersion: nil, headerFields: nil)!)
        }
        let r = await ShareClient.send(SharePayload(text: "x"), token: token(), relayHost: relay, session: echo)
        #expect(!"\(r)".contains("talos_share_"))
    }

    @Test func refusalsDoNotCarryFileNamesOrTheToken() async throws {
        let d = try scratch(); defer { try? FileManager.default.removeItem(at: d) }
        let f = ShareFile(url: try makeFile(d, name: "secret-diagnosis.pdf", bytes: 4), filename: "secret-diagnosis.pdf", mimeType: "application/pdf")
        let leak = "secret-diagnosis.pdf \(goodSecret)"
        let s = MockSession { _ in throw URLError(.timedOut, userInfo: [NSLocalizedDescriptionKey: leak, NSURLErrorFailingURLStringErrorKey: leak]) }
        let r = await ShareClient.send(SharePayload(files: [f]), token: token([.text, .files]), relayHost: relay, session: s)
        #expect(r == .network(code: URLError.timedOut.rawValue))
        #expect(!"\(r)".contains("secret-diagnosis") && !"\(r)".contains(goodSecret))
    }
}

@Suite("Default URLSession")
struct DefaultSessionTests {
    @Test func theDefaultSessionKeepsNoCookiesOrCache() {
        let c = ShareURLSession.makeConfiguration()
        #expect(c.httpCookieStorage == nil)
        #expect(c.urlCache == nil)
        #expect(c.httpShouldSetCookies == false)
        #expect(c.waitsForConnectivity == false)
    }
}
