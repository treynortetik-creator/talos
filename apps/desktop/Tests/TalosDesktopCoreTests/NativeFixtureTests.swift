import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Native fixtures")
struct NativeFixtureTests {
  @Test func unsafeMessagesFromThePageAreRejected() {
    let bad: [[String: Any]] = [
      ["type": "open_external", "url": "javascript:alert(1)"],
      ["type": "open_external", "url": "file:///etc/passwd"],
      ["type": "notify", "title": "T", "body": "b", "navigate": "https://evil.example.net"],
      ["type": "notify", "title": "T", "body": "b", "navigate": "/\\evil.example"],
      ["type": "notify", "title": "T", "body": "b", "navigate": "/\t/evil.example"],
      ["type": "badge", "count": 1, "extra": true],
      ["type": "eval", "js": "1"],
      ["type": "capture_ack", "req": "r12", "ok": false, "reason": "busy"],
      ["type": "capture_ack", "req": "r12", "ok": "yes"],
      ["type": "capture_ack", "req": "has space", "ok": true],
      ["type": "capture_ack", "req": "r12", "ok": true, "extra": 1],
    ]
    for m in bad { #expect(WebToNative.decode(m) == nil, "\(m) must be refused") }
  }

  @Test func appPathRules() {
    for good in ["/", "/t/general", "/card/c_01ABC", "/settings/health", "/search?q=a%20b#x"] {
      #expect(AppPath.isValid(good), "\(good)")
    }
    for bad in ["", "t/x", "//evil.example", "https://evil.example", "/media/x", "/MEDIA/x", "/%6dedia/x", "/%256dedia/x", "/api/x",
      "/ws", "/bridge/x", "/hook/x", "/a/../media/x", "/a/%2e%2e/media", "/\\evil.com", "/ x", "/\u{1}", "/a\u{7f}b",
      "/" + String(repeating: "a", count: 600)]
    {
      #expect(!AppPath.isValid(bad), "\(bad)")
    }
  }

  @Test func externalUrls() {
    #expect(ExternalURL.parse("https://example.com/a") != nil)
    #expect(ExternalURL.parse("http://example.com") != nil)
    #expect(ExternalURL.parse("mailto:a@example.com") != nil)
    for bad in ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "talos://x", "https://", "ftp://x.com", ""] {
      #expect(ExternalURL.parse(bad) == nil, "\(bad)")
    }
  }

  @Test func theJavascriptLineIsASingleStringLiteral() throws {
    let nasty = "hi\"); alert(1); (\"\n\u{2028}</script>"
    let js = try #require(NativeToWeb.compose(threadId: "general", text: nasty).javascript())
    #expect(js.hasPrefix("window.talosNative && window.talosNative.receive(\""))
    #expect(js.hasSuffix("\")"))
    #expect(!js.contains("\n"))
    // The argument round-trips to exactly the validated JSON message.
    let arg = String(js.dropFirst("window.talosNative && window.talosNative.receive(".count).dropLast())
    let decoded = try #require(try JSONSerialization.jsonObject(with: Data(arg.utf8), options: [.fragmentsAllowed]) as? String)
    let obj = try #require(try JSONSerialization.jsonObject(with: Data(decoded.utf8)) as? [String: Any])
    #expect(obj["text"] as? String == nasty)
  }
}
