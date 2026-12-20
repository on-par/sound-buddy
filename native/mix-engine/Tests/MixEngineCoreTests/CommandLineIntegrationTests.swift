// SPDX-License-Identifier: MIT
// Drives the built sb-mix-engine binary the way Electron does: argv in,
// NDJSON out, SIGTERM to cancel.
import AVFoundation
import XCTest
@testable import MixEngineCore
import MixPlan

private func helperURL() -> URL {
    // Test bundles and the executable share the build products directory.
    Bundle(for: CommandLineIntegrationTests.self).bundleURL.deletingLastPathComponent().appendingPathComponent("sb-mix-engine")
}

private struct RunResult { let status: Int32; let events: [[String: Any]] }

private func runHelper(_ args: [String], onEvent: ((Process, [String: Any]) -> Void)? = nil) throws -> RunResult {
    let p = Process()
    p.executableURL = helperURL()
    p.arguments = args
    let pipe = Pipe()
    p.standardOutput = pipe
    try p.run()
    var events: [[String: Any]] = []
    var pending = Data()
    let handle = pipe.fileHandleForReading
    while true {
        let chunk = handle.availableData
        if chunk.isEmpty { break }
        pending.append(chunk)
        while let nl = pending.firstIndex(of: 0x0A) {
            let line = pending[pending.startIndex..<nl]
            pending.removeSubrange(pending.startIndex...nl)
            let obj = try JSONSerialization.jsonObject(with: line) as! [String: Any]
            events.append(obj)
            onEvent?(p, obj)
        }
    }
    p.waitUntilExit()
    return RunResult(status: p.terminationStatus, events: events)
}

private func makeSession(seconds: Double) throws -> URL {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("sb-cli-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1,
                                   AVLinearPCMBitDepthKey: 24, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false]
    let file = try AVAudioFile(forWriting: dir.appendingPathComponent("t1.wav"), settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    let frames = AVAudioFrameCount(48_000 * seconds)
    let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames)!
    buf.frameLength = frames
    for n in 0..<Int(frames) { buf.floatChannelData![0][n] = Float(0.25 * sin(Double(n) / 10)) }
    try file.write(from: buf)
    let manifest = #"{"sampleRate":48000,"tracks":[{"id":"t1","label":"Vox","kind":"mono","file":"t1.wav"}]}"#
    try Data(manifest.utf8).write(to: dir.appendingPathComponent("session.json"))
    let mix = #"{"version":1,"tracks":[{"trackId":"t1","gainDb":0,"pan":0,"mute":false,"solo":false,"destination":"main","sends":[],"inserts":[{"kind":"au","componentId":"aufx:nbeq:appl","name":"EQ","bypass":false}],"directOut":null}],"buses":[],"main":{"gainDb":0,"mute":false,"output":[0,1],"inserts":[]}}"#
    try Data(mix.utf8).write(to: dir.appendingPathComponent("mix.json"))
    return dir
}

final class CommandLineIntegrationTests: XCTestCase {
    func testListPluginsPrintsOneJsonEvent() throws {
        let r = try runHelper(["list-plugins"])
        XCTAssertEqual(r.status, 0)
        XCTAssertEqual(r.events.count, 1)
        XCTAssertEqual(r.events[0]["type"] as? String, "plugins")
        XCTAssertFalse((r.events[0]["plugins"] as? [Any] ?? []).isEmpty)
    }

    func testUsageErrorExitsTwoWithAnErrorEvent() throws {
        let r = try runHelper(["render", "--session", "/x"])
        XCTAssertEqual(r.status, 2)
        XCTAssertEqual(r.events.last?["code"] as? String, "usage")
    }

    func testRenderEndToEnd() throws {
        let dir = try makeSession(seconds: 1)
        defer { try? FileManager.default.removeItem(at: dir) }
        let out = dir.appendingPathComponent("out")
        let r = try runHelper(["render", "--session", dir.path, "--mix", dir.appendingPathComponent("mix.json").path, "--out", out.path])
        XCTAssertEqual(r.status, 0, "\(r.events)")
        XCTAssertEqual(r.events.first?["type"] as? String, "start")
        XCTAssertEqual(r.events.last?["type"] as? String, "done")
        let outputs = r.events.last?["outputs"] as? [[String: String]]
        XCTAssertEqual(outputs?.first?["path"], out.appendingPathComponent("main.wav").path)
        XCTAssertTrue(FileManager.default.fileExists(atPath: out.appendingPathComponent("main.wav").path))
    }

    func testRenderErrorExitsOneWithACode() throws {
        let dir = try makeSession(seconds: 0.1)
        defer { try? FileManager.default.removeItem(at: dir) }
        let r = try runHelper(["render", "--session", dir.path, "--mix", dir.appendingPathComponent("nope.json").path, "--out", dir.path])
        XCTAssertEqual(r.status, 1)
        XCTAssertEqual(r.events.last?["code"] as? String, "mix-unreadable")
    }

    func testSigtermCancelsCleanly() throws {
        let dir = try makeSession(seconds: 1)
        defer { try? FileManager.default.removeItem(at: dir) }
        let out = dir.appendingPathComponent("out")
        var signalled = false
        // A long silent tail keeps the render busy long enough to be cancelled.
        let r = try runHelper(["render", "--session", dir.path, "--mix", dir.appendingPathComponent("mix.json").path,
                         "--out", out.path, "--tail", "3600"]) { p, e in
            if e["type"] as? String == "progress", !signalled {
                signalled = true
                kill(p.processIdentifier, SIGTERM)
            }
        }
        XCTAssertTrue(signalled)
        XCTAssertEqual(r.status, 130)
        XCTAssertEqual(r.events.last?["type"] as? String, "cancelled")
        XCTAssertEqual((try? FileManager.default.contentsOfDirectory(atPath: out.path)) ?? [], [])
    }

    func testInsertsLoadOutOfProcessByDefault() throws {
        let spec = InsertSpec(componentId: AUComponentId(parse: "aufx:dcmp:appl")!, name: "Dyn", bypass: true, state: nil,
                              channels: 2, owner: "Main")
        let outOfProcess = try loadInsert(spec, inProcess: false)
        XCTAssertFalse(outOfProcess.auAudioUnit.isLoadedInProcess)
        XCTAssertTrue(outOfProcess.auAudioUnit.shouldBypassEffect)
        let inProcess = try loadInsert(spec, inProcess: true)
        XCTAssertTrue(inProcess.auAudioUnit.isLoadedInProcess)
    }
}
