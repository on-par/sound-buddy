// SPDX-License-Identifier: MIT
// Live record + processed print (ADR-0174) without hardware: a multichannel
// sine WAV stands in for the interface (FileDriver), driving the same
// real-time path a device does. Checks the dry stems are bit-for-bit the
// input (at 24-bit), session.json matches stream.py's, the print and the
// captured device outputs follow the mix, and the binary handles set-mix and
// SIGTERM. Device clocking, real xruns and true latency are hardware-only.
import AVFoundation
import XCTest
@testable import MixEngineCore
import MixPlan
import SBObjCSupport

private let rate = 48_000
private let lsb24: Float = 1.0 / 8_388_608
private let eps: Float = 4 * lsb24

private func helperURL() -> URL {
    Bundle(for: LiveIntegrationTests.self).bundleURL.deletingLastPathComponent().appendingPathComponent("sb-mix-engine")
}

/// ch0: 440 Hz at 0.5; ch1: silence; ch2/ch3: 1 kHz at 0.25 and 0.125.
private func writeInput(_ url: URL, seconds: Double) throws {
    let settings = wavSettings(rate: Double(rate), channels: 4)
    let file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    let frames = AVAudioFrameCount(Double(rate) * seconds)
    let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames)!
    buf.frameLength = frames
    for n in 0..<Int(frames) {
        let t = Double(n) / Double(rate)
        buf.floatChannelData![0][n] = Float(0.5 * sin(2 * .pi * 440 * t))
        buf.floatChannelData![1][n] = 0
        buf.floatChannelData![2][n] = Float(0.25 * sin(2 * .pi * 1000 * t))
        buf.floatChannelData![3][n] = Float(0.125 * sin(2 * .pi * 1000 * t))
    }
    try file.write(from: buf)
}

private func read(_ url: URL) throws -> [[Float]] {
    let f = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
    let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
    try f.read(into: buf)
    return (0..<Int(f.processingFormat.channelCount)).map { Array(UnsafeBufferPointer(start: buf.floatChannelData![$0], count: Int(buf.frameLength))) }
}

private func peak(_ x: [Float]) -> Float { x.reduce(0) { max($0, abs($1)) } }

private final class Fixture {
    let dir: URL
    let input: URL
    var session: URL { dir.appendingPathComponent("inputs-1") }
    var print: URL { dir.appendingPathComponent("print") }
    init(seconds: Double = 0.5) throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("sb-live-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        input = dir.appendingPathComponent("input.wav")
        try writeInput(input, seconds: seconds)
    }
    deinit { try? FileManager.default.removeItem(at: dir) }

    func writeMix(_ mix: SessionMix) throws -> String {
        let url = dir.appendingPathComponent("mix.json")
        try JSONEncoder().encode(mix).write(to: url)
        return url.path
    }

    func request(mix: String? = nil) -> LiveRequest {
        var r = LiveRequest(sessionDir: session.path, channels: "0,2-3")
        r.labels = ["Kick", "Keys"]
        r.mixPath = mix
        r.printDir = print.path
        return r
    }

    /// Runs a whole take in-process until the file ends.
    func run(_ r: LiveRequest, outputFile: URL? = nil, outputChannels: Int? = nil) throws -> (LiveStopped, [EngineEvent]) {
        let driver = try FileDriver(input: input, pace: false, bufferFrames: 256, outputFile: outputFile, outputChannels: outputChannels)
        let lock = NSLock()
        var events: [EngineEvent] = []
        let take = try LiveTake(r, driver: driver) { e in lock.lock(); events.append(e); lock.unlock() }
        try take.start()
        while !driver.ended { usleep(2_000) }
        let stopped = take.stop()
        return (stopped, events)
    }
}

private func strip(_ id: String, gainDb: Double = 0, destination: String = mainBusId) -> MixTrackStrip {
    MixTrackStrip(trackId: id, gainDb: gainDb, pan: 0, mute: false, solo: false, destination: destination, sends: [], inserts: [], directOut: nil)
}

final class LiveSupportTests: XCTestCase {
    func testRingIsAllOrNothingAndWraps() {
        let ring = SBRingCreate(8)
        defer { SBRingDestroy(ring) }
        var a: [Float] = [1, 2, 3, 4, 5, 6]
        XCTAssertTrue(SBRingWrite(ring, &a, 6))
        XCTAssertFalse(SBRingWrite(ring, &a, 3), "never a partial write")
        XCTAssertEqual(SBRingAvailable(ring), 6)
        var out = [Float](repeating: 0, count: 8)
        XCTAssertEqual(SBRingRead(ring, &out, 4), 4)
        XCTAssertEqual(Array(out[0..<4]), [1, 2, 3, 4])
        XCTAssertTrue(SBRingWriteZeros(ring, 4)) // wraps past the end
        XCTAssertEqual(SBRingFree(ring), 2)
        XCTAssertEqual(SBRingRead(ring, &out, 8), 6)
        XCTAssertEqual(Array(out[0..<6]), [5, 6, 0, 0, 0, 0])
    }

    func testStatsTrackLoadPeaksAndCounters() {
        let s = SBLiveStatsCreate()
        defer { SBLiveStatsDestroy(s) }
        SBLiveStatsAddCallback(s, 100, 1000)
        SBLiveStatsAddCallback(s, 500, 1000)
        SBLiveStatsAddOverload(s)
        SBLiveStatsAddRenderError(s)
        SBLiveStatsAddDropped(s, 256)
        let first = SBLiveStatsRead(s, true)
        XCTAssertEqual(first.callbacks, 2)
        XCTAssertEqual(first.windowLoad, 0.3, accuracy: 1e-9)
        XCTAssertEqual(first.windowPeakLoad, 0.5, accuracy: 1e-6)
        XCTAssertEqual(first.overloads, 1)
        XCTAssertEqual(first.renderErrors, 1)
        XCTAssertEqual(first.droppedFrames, 256)
        let second = SBLiveStatsRead(s, false)
        XCTAssertEqual(second.windowLoad, 0, "the window was reset")
        XCTAssertEqual(second.totalLoad, 0.3, accuracy: 1e-9)
        XCTAssertEqual(second.peakLoad, 0.5, accuracy: 1e-6)
    }

    func testSlotSwapWaitsForTheCycleHoldingTheOldValue() {
        let slot = SBSlotCreate()
        defer { SBSlotDestroy(slot) }
        var a = 1, b = 2
        SBSlotStore(slot, &a)
        XCTAssertEqual(SBSlotAcquire(slot)?.assumingMemoryBound(to: Int.self).pointee, 1)
        SBSlotStore(slot, &b)
        XCTAssertFalse(SBSlotWaitIdle(slot, 2), "a cycle still holds the old value")
        SBSlotRelease(slot)
        XCTAssertTrue(SBSlotWaitIdle(slot, 2))
        XCTAssertEqual(SBSlotAcquire(slot)?.assumingMemoryBound(to: Int.self).pointee, 2)
        SBSlotRelease(slot)
    }
}

final class LiveIntegrationTests: XCTestCase {
    func testDryStemsAreTheInputAndSessionJsonMatchesStreamPy() throws {
        let fx = try Fixture()
        let (stopped, events) = try fx.run(fx.request())
        XCTAssertEqual(stopped.frames, rate / 2)
        XCTAssertEqual(stopped.stems.map(\.path), [fx.session.appendingPathComponent("01-kick.wav").path,
                                                   fx.session.appendingPathComponent("02-keys.wav").path])
        let input = try read(fx.input)
        let kick = try read(URL(fileURLWithPath: stopped.stems[0].path))
        let keys = try read(URL(fileURLWithPath: stopped.stems[1].path))
        XCTAssertEqual(kick.count, 1)
        XCTAssertEqual(keys.count, 2)
        XCTAssertEqual(kick[0].count, input[0].count)
        for n in stride(from: 0, to: input[0].count, by: 97) {
            XCTAssertEqual(kick[0][n], input[0][n], accuracy: eps)
            XCTAssertEqual(keys[0][n], input[2][n], accuracy: eps)
            XCTAssertEqual(keys[1][n], input[3][n], accuracy: eps)
        }
        let manifest = try SessionManifest.decode(Data(contentsOf: URL(fileURLWithPath: stopped.sessionJson)))
        XCTAssertEqual(manifest.tracks.map(\.id), ["t1", "t2"])
        XCTAssertEqual(manifest.tracks.map(\.label), ["Kick", "Keys"])
        let raw = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: stopped.sessionJson))) as! [String: Any]
        XCTAssertEqual(raw["name"] as? String, "inputs-1")
        XCTAssertEqual((raw["tracks"] as! [[String: Any]]).map { $0["sourceChannels"] as! [Int] }, [[0], [2, 3]])
        XCTAssertEqual((raw["tracks"] as! [[String: Any]]).map { $0["frames"] as! Int }, [rate / 2, rate / 2])

        guard case .started(let s)? = events.first else { return XCTFail("\(events.first.map { "\($0)" } ?? "none")") }
        XCTAssertEqual(s.sampleRate, rate)
        XCTAssertEqual(s.inputChannels, 4)
        XCTAssertFalse(s.playOut)
        XCTAssertNil(s.latency.roundTripMs)
        XCTAssertTrue(events.contains { if case .meters = $0 { return true }; return false })
        XCTAssertEqual(stopped.xruns, LiveXruns(overloads: 0, renderErrors: 0, droppedFrames: 0))
    }

    func testDefaultMixPrintsMainWithTheSharedPanLaw() throws {
        let fx = try Fixture()
        let (stopped, _) = try fx.run(fx.request())
        XCTAssertEqual(stopped.prints.map(\.id), ["main"])
        XCTAssertEqual(stopped.prints[0].path, fx.print.appendingPathComponent("main.wav").path)
        let main = try read(URL(fileURLWithPath: stopped.prints[0].path))
        let input = try read(fx.input)
        let (l, r) = panGains(0)
        XCTAssertEqual(main[0].count, input[0].count, "the print is sample-aligned with the stems")
        for n in stride(from: 0, to: input[0].count, by: 89) {
            XCTAssertEqual(main[0][n], l * input[0][n] + l * input[2][n], accuracy: 1e-4)
            XCTAssertEqual(main[1][n], r * input[0][n] + r * input[3][n], accuracy: 1e-4)
        }
    }

    func testPrintedGroupBusAndDeviceOutputs() throws {
        let fx = try Fixture()
        let drums = MixBus(id: "drums", name: "Drums", kind: .group, gainDb: -6, mute: false, output: .main, inserts: [], print: true)
        let mix = SessionMix(version: mixModelVersion, tracks: [strip("t1", destination: "drums"), strip("t2")], buses: [drums],
                             main: MixMain(gainDb: 0, mute: false, output: [2, 3], inserts: []))
        let out = fx.dir.appendingPathComponent("outputs.wav")
        let (stopped, _) = try fx.run(fx.request(mix: try fx.writeMix(mix)), outputFile: out, outputChannels: 4)
        XCTAssertEqual(stopped.prints.map(\.id), ["main", "drums"])
        let bus = try read(URL(fileURLWithPath: stopped.prints[1].path))
        let main = try read(URL(fileURLWithPath: stopped.prints[0].path))
        let input = try read(fx.input)
        let (l, _) = panGains(0)
        let g = Float(dbToGain(-6))
        XCTAssertEqual(peak(bus[0]), g * l * 0.5, accuracy: 1e-3, "kick through the group at -6 dB")
        let outputs = try read(out)
        XCTAssertEqual(outputs.count, 4)
        XCTAssertEqual(peak(outputs[0]), 0, "nothing is routed to outputs 1–2")
        XCTAssertEqual(peak(outputs[1]), 0)
        for n in stride(from: 0, to: input[0].count, by: 101) {
            XCTAssertEqual(outputs[2][n], main[0][n], accuracy: 1e-4, "Main plays on outputs 3–4")
            XCTAssertEqual(outputs[3][n], main[1][n], accuracy: 1e-4)
        }
    }

    func testAnInvalidMixFailsBeforeAnythingIsWritten() throws {
        let fx = try Fixture()
        let mix = SessionMix(version: mixModelVersion, tracks: [strip("t1", destination: "nope"), strip("t2")], buses: [],
                             main: MixMain(gainDb: 0, mute: false, output: [0, 1], inserts: []))
        let driver = try FileDriver(input: fx.input, pace: false, bufferFrames: 256, outputFile: nil, outputChannels: nil)
        XCTAssertThrowsError(try LiveTake(fx.request(mix: try fx.writeMix(mix)), driver: driver) { _ in }) {
            XCTAssertEqual(($0 as? EngineError)?.code, "invalid-mix")
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: fx.session.path))
    }

    func testTooFewInputChannelsIsAnActionableError() throws {
        let fx = try Fixture()
        var r = fx.request()
        r.channels = "0,4"
        let driver = try FileDriver(input: fx.input, pace: false, bufferFrames: 256, outputFile: nil, outputChannels: nil)
        XCTAssertThrowsError(try LiveTake(r, driver: driver) { _ in }) {
            XCTAssertEqual(($0 as? EngineError)?.code, "tracks")
            XCTAssertTrue(($0 as? EngineError)?.message.contains("4 input channels") == true)
        }
    }
}

// MARK: - The binary, the way Electron drives it

private final class LiveProcess {
    let process = Process()
    let stdin = Pipe()
    private let stdout = Pipe()
    private(set) var events: [[String: Any]] = []
    private let lock = NSLock()
    private let done = DispatchSemaphore(value: 0)

    init(_ args: [String]) throws {
        process.executableURL = helperURL()
        process.arguments = args
        process.standardInput = stdin
        process.standardOutput = stdout
        try process.run()
        Thread { [self] in
            var pending = Data()
            let h = stdout.fileHandleForReading
            while true {
                let chunk = h.availableData
                if chunk.isEmpty { break }
                pending.append(chunk)
                while let nl = pending.firstIndex(of: 0x0A) {
                    let line = pending[pending.startIndex..<nl]
                    pending.removeSubrange(pending.startIndex...nl)
                    if let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any] {
                        lock.lock(); events.append(obj); lock.unlock()
                    }
                }
            }
            done.signal()
        }.start()
    }

    func waitFor(_ type: String, timeout: Double = 10) -> [String: Any]? {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            lock.lock(); let hit = events.first { $0["type"] as? String == type }; lock.unlock()
            if let hit { return hit }
            usleep(10_000)
        }
        return nil
    }

    func send(_ json: String) { stdin.fileHandleForWriting.write(Data((json + "\n").utf8)) }

    func finish() -> Int32 {
        process.waitUntilExit()
        done.wait()
        return process.terminationStatus
    }
}

final class LiveCommandLineIntegrationTests: XCTestCase {
    func testSetMixHotSwapsAndSigtermFinalisesEveryFile() throws {
        let fx = try Fixture(seconds: 30)
        let p = try LiveProcess(["live", "--session", fx.session.path, "--channels", "0,2-3", "--labels", #"["Kick","Keys"]"#,
                                 "--input-file", fx.input.path, "--pace", "--print-dir", fx.print.path, "--meter-interval", "0.05"])
        let started = try XCTUnwrap(p.waitFor("started"), "\(p.events)")
        XCTAssertEqual((started["prints"] as? [[String: String]])?.first?["id"], "main")
        XCTAssertNotNil(p.waitFor("meters"))

        // Level-only change: lands in place.
        let quiet = #"{"cmd":"set-mix","mix":{"version":1,"tracks":[{"trackId":"t1","gainDb":-6,"pan":0,"mute":false,"solo":false,"destination":"main","sends":[],"inserts":[],"directOut":null},{"trackId":"t2","gainDb":0,"pan":0,"mute":true,"solo":false,"destination":"main","sends":[],"inserts":[],"directOut":null}],"buses":[],"main":{"gainDb":0,"mute":false,"output":[0,1],"inserts":[]}}}"#
        p.send(quiet)
        let applied = try XCTUnwrap(p.waitFor("mix-applied"))
        XCTAssertEqual(applied["rebuilt"] as? Bool, false)

        // An insert changes the graph: rebuilt beside the running one and swapped in.
        p.send(#"{"cmd":"set-mix","mix":{"version":1,"tracks":[{"trackId":"t1","gainDb":0,"pan":0,"mute":false,"solo":false,"destination":"main","sends":[],"inserts":[{"kind":"au","componentId":"aufx:nbeq:appl","name":"EQ","bypass":false}],"directOut":null},{"trackId":"t2","gainDb":0,"pan":0,"mute":false,"solo":false,"destination":"main","sends":[],"inserts":[],"directOut":null}],"buses":[],"main":{"gainDb":0,"mute":false,"output":[0,1],"inserts":[]}}}"#)
        let end = Date().addingTimeInterval(15)
        var rebuilt = false
        while Date() < end && !rebuilt {
            rebuilt = p.events.contains { $0["type"] as? String == "mix-applied" && $0["rebuilt"] as? Bool == true }
            usleep(20_000)
        }
        XCTAssertTrue(rebuilt, "\(p.events.filter { $0["type"] as? String != "meters" })")

        // A bad line is a warning, not a crash.
        p.send("nonsense")
        XCTAssertNotNil(p.waitFor("warning"))

        kill(p.process.processIdentifier, SIGTERM)
        XCTAssertEqual(p.finish(), 0)
        let stopped = try XCTUnwrap(p.events.last)
        XCTAssertEqual(stopped["type"] as? String, "stopped", "\(stopped)")
        let frames = try XCTUnwrap(stopped["frames"] as? Int)
        XCTAssertGreaterThan(frames, 0)
        XCTAssertLessThan(frames, 30 * rate, "stopped early by SIGTERM")
        let kick = try read(fx.session.appendingPathComponent("01-kick.wav"))
        let main = try read(fx.print.appendingPathComponent("main.wav"))
        XCTAssertEqual(kick[0].count, frames, "the stem header was finalised with every frame")
        XCTAssertEqual(main[0].count, frames, "the print is as long as the stems")
        XCTAssertNotNil(try? SessionManifest.decode(Data(contentsOf: fx.session.appendingPathComponent("session.json"))))
        XCTAssertNotNil(stopped["cpuPercent"] as? Double)
    }

    func testStdinStopEndsTheTake() throws {
        let fx = try Fixture(seconds: 30)
        let p = try LiveProcess(["live", "--session", fx.session.path, "--channels", "0", "--input-file", fx.input.path, "--pace"])
        XCTAssertNotNil(p.waitFor("started"))
        p.send(#"{"cmd":"stop"}"#)
        XCTAssertEqual(p.finish(), 0)
        XCTAssertEqual(p.events.last?["type"] as? String, "stopped")
        XCTAssertTrue(FileManager.default.fileExists(atPath: fx.session.appendingPathComponent("print/main.wav").path),
                      "the print defaults to <session>/print")
    }

    func testAMissingDeviceIsAnErrorEvent() throws {
        let fx = try Fixture(seconds: 0.1)
        let p = try LiveProcess(["live", "--session", fx.session.path, "--channels", "0", "--device", "No Such Interface \(UUID().uuidString)"])
        XCTAssertEqual(p.finish(), 1)
        XCTAssertEqual(p.events.last?["code"] as? String, "device-missing")
        XCTAssertTrue((p.events.last?["message"] as? String ?? "").contains("is not connected"))
    }
}
