// Regression tests for the share extension core.
import Darwin
import Foundation
import Testing

@testable import TalosShareCore

// MARK: - Only real files are read

@Suite("Review I1: payload files")
struct ReviewI1ContractTests {

    // GUARD. A symlink, a directory and a FIFO are refused before any byte is read.
    @Test func nonRegularFilesAreRefused() throws {
        let d = try scratch(); defer { try? FileManager.default.removeItem(at: d) }
        let target = try makeFile(d, name: "real", bytes: 4)
        let link = d.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)
        let fifo = d.appendingPathComponent("fifo"); #expect(mkfifo(fifo.path, 0o600) == 0)
        for u in [link, d, fifo] {
            let p = SharePayload(files: [ShareFile(url: u, filename: "x", mimeType: "image/png")])
            #expect(throws: ShareRefusal.fileUnreadable) { try p.validate(scopes: [.text, .files]) }
        }
    }
}

// MARK: - Memory: the share extension has a hard memory ceiling (spec 6.1 "never load a 20 MB video into memory")

private func footprintBytes() -> Int64 {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let kr = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
    }
    return kr == KERN_SUCCESS ? Int64(info.phys_footprint) : -1
}

@Suite("Review I1: streaming memory", .serialized)
struct ReviewI1MemoryTests {
    // Four 20 MiB files must stream through without the process growing by anything like 80 MiB.
    @Test func fourMaxFilesStreamWithoutHoldingThemInMemory() throws {
        let d = try scratch(); defer { try? FileManager.default.removeItem(at: d) }
        let files = try (0..<4).map { i in
            ShareFile(url: try makeFile(d, name: "v\(i).mp4", bytes: Int(ShareLimits.fileBytes)), filename: "v\(i).mp4", mimeType: "video/mp4")
        }
        let before = footprintBytes()
        var peak = before
        let out = d.appendingPathComponent("body")
        try MultipartWriter().write(SharePayload(files: files), to: out)
        peak = max(peak, footprintBytes())
        let grew = (peak - before) / (1024 * 1024)
        #expect(grew < 32, "footprint grew \(grew) MiB writing an 80 MiB body")
    }
}

// MARK: - The default session against a real loopback socket

/// A loopback pair: `redirector` answers every POST with 307 to `sink`; `sink` counts what reaches it.
private final class RedirectRig: @unchecked Sendable {
    let proc = Process()
    let redirector: URL, sink: URL
    static let script = #"""
import http.server, json, sys, threading
hits = []
class Sink(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        b = json.dumps(hits).encode(); self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0); self.rfile.read(n)
        hits.append({"auth": self.headers.get("Authorization") or ""})
        b = b'{"share_id":"SINK"}'; self.send_response(202); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
sink = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Sink)
class Redir(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0); self.rfile.read(n)
        self.send_response(307); self.send_header("Location", "http://127.0.0.1:%d/api/share" % sink.server_port); self.send_header("Content-Length", "0"); self.end_headers()
red = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redir)
threading.Thread(target=sink.serve_forever, daemon=True).start()
threading.Thread(target=red.serve_forever, daemon=True).start()
print(red.server_port, sink.server_port, flush=True)
sys.stdin.read()
"""#

    init() throws {
        let out = Pipe(), inp = Pipe()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        proc.arguments = ["-I", "-c", Self.script]
        proc.standardOutput = out
        proc.standardInput = inp
        try proc.run()
        var line = Data()
        while !line.contains(0x0a), let b = try out.fileHandleForReading.read(upToCount: 1), !b.isEmpty { line += b }
        let ports = String(decoding: line, as: UTF8.self).split(separator: " ").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard ports.count == 2 else { throw URLError(.cannotConnectToHost) }
        redirector = URL(string: "http://127.0.0.1:\(ports[0])")!
        sink = URL(string: "http://127.0.0.1:\(ports[1])")!
    }

    func sinkHits() async throws -> [[String: String]] {
        let (d, _) = try await URLSession(configuration: .ephemeral).data(from: sink)
        return (try JSONSerialization.jsonObject(with: d) as? [[String: String]]) ?? []
    }

    func stop() { proc.terminate(); proc.waitUntilExit() }
}

@Suite("Review I1: default session on a real socket")
struct ReviewI1RedirectTests {
    // GUARD. Proves through URLSession itself (not a hand call of the delegate method) that the per-task delegate is
    // consulted for `upload(for:fromFile:delegate:)`: the 307 is returned, and the Bearer never reaches the sink.
    @Test func aRealRedirectIsNotFollowedAndTheBearerStaysHome() async throws {
        let rig = try RedirectRig(); defer { rig.stop() }
        let r = await ShareClient.send(
            SharePayload(text: "x"), token: token(), relayHost: rig.redirector, session: ShareURLSession(), allowLoopbackHTTP: true)
        #expect(r == .rejected(status: 307, code: nil))
        let hits = try await rig.sinkHits()
        #expect(hits.isEmpty, "the sink got \(hits.count) request(s)")
        #expect(!hits.contains { $0["auth"]?.contains("talos_share_") == true })
    }
}
