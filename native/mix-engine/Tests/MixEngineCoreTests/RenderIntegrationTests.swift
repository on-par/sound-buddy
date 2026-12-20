// SPDX-License-Identifier: MIT
// Integration tests (#1936): generate a sine session on disk, render it
// through AVAudioEngine (with Apple's built-in Audio Units, out-of-process),
// and measure the WAVs that come out.
import AVFoundation
import XCTest
@testable import MixEngineCore
import MixPlan
import SBObjCSupport

private let rate = 48_000
private let seconds = 0.5
/// Skip filter/AU start-up transients when measuring.
private let edgeFrames = 4096

private struct Tone { let id: String; let freq: Double; let amp: Double; let stereo: Bool }

private final class Fixture {
    let dir: URL
    let out: URL
    init() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("sb-mix-\(UUID().uuidString)")
        out = dir.appendingPathComponent("render")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(at: dir) }

    func writeSession(_ tones: [Tone], fileRate: Int = rate) throws {
        var tracks: [[String: Any]] = []
        for t in tones {
            let file = "\(t.id).wav"
            try writeSine(dir.appendingPathComponent(file), freq: t.freq, amp: t.amp, channels: t.stereo ? 2 : 1, rate: fileRate)
            tracks.append(["id": t.id, "label": t.id, "kind": t.stereo ? "stereo" : "mono", "file": file])
        }
        let manifest: [String: Any] = ["sampleRate": rate, "tracks": tracks]
        try JSONSerialization.data(withJSONObject: manifest).write(to: dir.appendingPathComponent("session.json"))
    }

    func writeMix(_ mix: SessionMix) throws -> URL {
        let url = dir.appendingPathComponent("mix.json")
        try JSONEncoder().encode(mix).write(to: url)
        return url
    }

    func render(_ mix: SessionMix, tail: Double = 0, events: ((EngineEvent) -> Void)? = nil,
                cancel: @escaping () -> Bool = { false }) throws -> RenderOutcome {
        let url = try writeMix(mix)
        return try renderMix(RenderInputs(sessionDir: dir, mixURL: url, outDir: out, tailSeconds: tail, inProcess: false),
                             emit: { events?($0) }, shouldCancel: cancel)
    }
}

private func writeSine(_ url: URL, freq: Double, amp: Double, channels: Int, rate: Int) throws {
    let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: channels,
                                   AVLinearPCMBitDepthKey: 24, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false]
    let file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    let frames = AVAudioFrameCount(Double(rate) * seconds)
    let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames)!
    buf.frameLength = frames
    for c in 0..<channels {
        for n in 0..<Int(frames) {
            buf.floatChannelData![c][n] = Float(amp * sin(2 * Double.pi * freq * Double(n) / Double(rate)))
        }
    }
    try file.write(from: buf)
}

/// Per-channel RMS of a WAV, ignoring the edges.
private func rms(_ url: URL) throws -> [Double] {
    let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
    let buf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: buf)
    let n = Int(buf.frameLength)
    return (0..<Int(buf.format.channelCount)).map { c in
        let p = buf.floatChannelData![c]
        var sum = 0.0
        for i in edgeFrames..<(n - edgeFrames) { sum += Double(p[i]) * Double(p[i]) }
        return sqrt(sum / Double(n - 2 * edgeFrames))
    }
}

private func sineRms(_ amp: Double) -> Double { amp / sqrt(2) }

private func strip(_ id: String, gainDb: Double = 0, pan: Double = 0, mute: Bool = false, solo: Bool = false,
                   destination: String = mainBusId, sends: [MixSend] = [], inserts: [MixInsert] = []) -> MixTrackStrip {
    MixTrackStrip(trackId: id, gainDb: gainDb, pan: pan, mute: mute, solo: solo, destination: destination,
                  sends: sends, inserts: inserts, directOut: nil)
}

private func mix(_ tracks: [MixTrackStrip], buses: [MixBus] = [], main: MixMain = MixMain(gainDb: 0, mute: false, output: [0, 1], inserts: [])) -> SessionMix {
    SessionMix(version: mixModelVersion, tracks: tracks, buses: buses, main: main)
}

private func au(_ id: String, name: String, bypass: Bool = false, state: String? = nil) -> MixInsert {
    MixInsert(kind: "au", componentId: id, name: name, bypass: bypass, state: state)
}

private let tol = 0.01 // linear RMS tolerance (signals are 0.1–0.5)

final class RenderIntegrationTests: XCTestCase {
    override func setUp() { SBResetCancel() }

    func testWritesA24BitMainAtTheSessionRateWithGainAndPan() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "kick", freq: 1000, amp: 0.5, stereo: false)])
        var events: [EngineEvent] = []
        let outcome = try f.render(mix([strip("kick", gainDb: -6, pan: -1)]), events: { events.append($0) })
        let main = f.out.appendingPathComponent("main.wav")
        XCTAssertEqual(outcome, .done([RenderedFile(id: "main", path: main.path)]))
        let file = try AVAudioFile(forReading: main)
        XCTAssertEqual(file.fileFormat.sampleRate, Double(rate))
        XCTAssertEqual(file.fileFormat.settings[AVLinearPCMBitDepthKey] as? Int, 24)
        XCTAssertEqual(file.fileFormat.channelCount, 2)
        XCTAssertEqual(file.length, AVAudioFramePosition(Double(rate) * seconds))
        let r = try rms(main)
        XCTAssertEqual(r[0], sineRms(0.5) * dbToGain(-6), accuracy: tol)
        XCTAssertEqual(r[1], 0, accuracy: 1e-4)
        guard case .start(let d, let sr, let outs)? = events.first else { return XCTFail("\(events)") }
        XCTAssertEqual(d, seconds, accuracy: 1e-6)
        XCTAssertEqual(sr, rate)
        XCTAssertEqual(outs, ["main"])
        guard case .progress(let last, _)? = events.last else { return XCTFail("\(events)") }
        XCTAssertEqual(last, 1, accuracy: 1e-9)
        XCTAssertFalse(FileManager.default.fileExists(atPath: f.out.appendingPathComponent(".partial-main.wav").path))
    }

    func testCentrePanIsMinus3dBPerSideAndStereoBalance() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.4, stereo: false), Tone(id: "keys", freq: 500, amp: 0.4, stereo: true)])
        _ = try f.render(mix([strip("vox"), strip("keys", mute: true)]))
        let centre = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(centre[0], sineRms(0.4) * Double(panGains(0).0), accuracy: tol)
        XCTAssertEqual(centre[1], sineRms(0.4) * Double(panGains(0).1), accuracy: tol)

        _ = try f.render(mix([strip("vox", mute: true), strip("keys", pan: 0.5)]))
        let bal = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(bal[0], sineRms(0.4) * Double(panGains(0.5).0), accuracy: tol)
        XCTAssertEqual(bal[1], sineRms(0.4) * Double(panGains(0.5).1), accuracy: tol)
    }

    func testSoloInPlaceSilencesEveryUnsoloedTrack() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "a", freq: 1000, amp: 0.5, stereo: false), Tone(id: "b", freq: 700, amp: 0.25, stereo: false)])
        _ = try f.render(mix([strip("a", pan: -1), strip("b", pan: 1)]))
        let both = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(both[0], sineRms(0.5), accuracy: tol)
        XCTAssertEqual(both[1], sineRms(0.25), accuracy: tol)

        _ = try f.render(mix([strip("a", pan: -1, solo: true), strip("b", pan: 1)]))
        let solo = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(solo[0], sineRms(0.5), accuracy: tol)
        XCTAssertEqual(solo[1], 0, accuracy: 1e-4)

        _ = try f.render(mix([strip("a", pan: -1, mute: true), strip("b", pan: 1)]))
        let muted = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(muted[0], 0, accuracy: 1e-4)
        XCTAssertEqual(muted[1], sineRms(0.25), accuracy: tol)
    }

    func testGroupBusSumsIntoMainAndPrintsItsOwnWav() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "kick", freq: 1000, amp: 0.5, stereo: false), Tone(id: "snare", freq: 700, amp: 0.25, stereo: false)])
        let drums = MixBus(id: "drums", name: "Drums", kind: .group, gainDb: -6, mute: false, output: .main, inserts: [], print: true)
        let outcome = try f.render(mix([strip("kick", pan: -1, destination: "drums"), strip("snare", pan: 1)], buses: [drums],
                                       main: MixMain(gainDb: -6, mute: false, output: [0, 1], inserts: [])))
        guard case .done(let files) = outcome else { return XCTFail() }
        XCTAssertEqual(files.map(\.id), ["main", "drums"])
        let print = try rms(f.out.appendingPathComponent("bus-drums.wav"))
        XCTAssertEqual(print[0], sineRms(0.5) * dbToGain(-6), accuracy: tol)
        XCTAssertEqual(print[1], 0, accuracy: 1e-4)
        let main = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(main[0], sineRms(0.5) * dbToGain(-12), accuracy: tol)
        XCTAssertEqual(main[1], sineRms(0.25) * dbToGain(-6), accuracy: tol)
    }

    func testPreFaderSendsIgnoreTheFaderAndPostFaderSendsFollowIt() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)])
        let verb = MixBus(id: "verb", name: "Verb", kind: .aux, gainDb: 0, mute: false, output: .device([2, 3]), inserts: [], print: true)

        _ = try f.render(mix([strip("vox", gainDb: -144, sends: [MixSend(busId: "verb", levelDb: -6, timing: .pre)])], buses: [verb]))
        let pre = try rms(f.out.appendingPathComponent("bus-verb.wav"))
        XCTAssertEqual(pre[0], sineRms(0.5) * dbToGain(-6), accuracy: tol, "pre send is unpanned, full level both sides")
        XCTAssertEqual(pre[1], sineRms(0.5) * dbToGain(-6), accuracy: tol)
        let main = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(main[0], 0, accuracy: 1e-4, "fader down, and a device-output aux never reaches Main")

        _ = try f.render(mix([strip("vox", gainDb: -144, sends: [MixSend(busId: "verb", levelDb: -6, timing: .post)])], buses: [verb]))
        XCTAssertEqual(try rms(f.out.appendingPathComponent("bus-verb.wav"))[0], 0, accuracy: 1e-4)

        _ = try f.render(mix([strip("vox", gainDb: -6, pan: 1, sends: [MixSend(busId: "verb", levelDb: 0, timing: .post)])], buses: [verb]))
        let post = try rms(f.out.appendingPathComponent("bus-verb.wav"))
        XCTAssertEqual(post[0], 0, accuracy: 1e-4, "post send carries the pan")
        XCTAssertEqual(post[1], sineRms(0.5) * dbToGain(-6), accuracy: tol)
    }

    func testAuxReturnsToMain() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)])
        let verb = MixBus(id: "verb", name: "Verb", kind: .aux, gainDb: -6, mute: false, output: .main, inserts: [], print: false)
        _ = try f.render(mix([strip("vox", mute: false, sends: [MixSend(busId: "verb", levelDb: 0, timing: .pre)])].map {
            var s = $0; s.gainDb = -144; return s
        }, buses: [verb]))
        let main = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(main[0], sineRms(0.5) * dbToGain(-6), accuracy: tol)
        XCTAssertEqual(main[1], sineRms(0.5) * dbToGain(-6), accuracy: tol)
    }

    func testAppleLowpassInsertProcessesAndBypassPassesThrough() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "hat", freq: 15_000, amp: 0.5, stereo: false)])
        let lpf = au("aufx:lpas:appl", name: "AULowpass")
        _ = try f.render(mix([strip("hat", pan: -1, inserts: [lpf])]))
        let filtered = try rms(f.out.appendingPathComponent("main.wav"))[0]
        XCTAssertLessThan(filtered, sineRms(0.5) * dbToGain(-6), "AULowpass (6.9 kHz default) must cut a 15 kHz tone")

        _ = try f.render(mix([strip("hat", pan: -1, inserts: [au("aufx:lpas:appl", name: "AULowpass", bypass: true)])]))
        XCTAssertEqual(try rms(f.out.appendingPathComponent("main.wav"))[0], sineRms(0.5), accuracy: tol)
    }

    func testStereoOnlyAuOnAMonoTrackAndBusAndMainInserts() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)])
        let eq = au("aufx:nbeq:appl", name: "AUNBandEQ")
        let verbIns = au("aufx:rvb2:appl", name: "AUReverb2")
        let drums = MixBus(id: "g", name: "G", kind: .group, gainDb: 0, mute: false, output: .main, inserts: [eq], print: true)
        let outcome = try f.render(mix([strip("vox", destination: "g", inserts: [verbIns])], buses: [drums],
                                       main: MixMain(gainDb: 0, mute: false, output: [0, 1], inserts: [eq])), tail: 0.25)
        guard case .done = outcome else { return XCTFail() }
        let main = try rms(f.out.appendingPathComponent("main.wav"))
        XCTAssertGreaterThan(main[0], 0.01, "signal survives reverb + EQ on track, group and main")
        let file = try AVAudioFile(forReading: f.out.appendingPathComponent("main.wav"))
        XCTAssertEqual(file.length, AVAudioFramePosition(Double(rate) * (seconds + 0.25)), "tail extends the render")
    }

    func testRestoresAuStateFromBase64FullState() throws {
        // Capture a real AULowpass state with the cutoff pulled down to 200 Hz.
        let desc = AudioComponentDescription(componentType: kAudioUnitType_Effect, componentSubType: fourCC("lpas"),
                                             componentManufacturer: fourCC("appl"), componentFlags: 0, componentFlagsMask: 0)
        let unit = try instantiateAudioUnit(desc, options: [])
        let cutoff = try XCTUnwrap(unit.auAudioUnit.parameterTree?.parameter(withAddress: AUParameterAddress(kLowPassParam_CutoffFrequency)))
        cutoff.value = 200
        let state = try encodePluginState(try XCTUnwrap(unit.auAudioUnit.fullState))
        XCTAssertNotNil(decodePluginState(state))
        XCTAssertNil(decodePluginState("not base64!"))

        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)])
        _ = try f.render(mix([strip("vox", pan: -1, inserts: [au("aufx:lpas:appl", name: "AULowpass")])]))
        let defaultCut = try rms(f.out.appendingPathComponent("main.wav"))[0]
        XCTAssertEqual(defaultCut, sineRms(0.5), accuracy: 0.03, "1 kHz passes the 6.9 kHz default")
        _ = try f.render(mix([strip("vox", pan: -1, inserts: [au("aufx:lpas:appl", name: "AULowpass", state: state)])]))
        XCTAssertLessThan(try rms(f.out.appendingPathComponent("main.wav"))[0], sineRms(0.5) * dbToGain(-6))
    }

    func testCancelLeavesNoFilesBehind() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)])
        var calls = 0
        let outcome = try f.render(mix([strip("vox")]), cancel: { calls += 1; return calls > 2 })
        XCTAssertEqual(outcome, .cancelled)
        let left = (try? FileManager.default.contentsOfDirectory(atPath: f.out.path)) ?? []
        XCTAssertEqual(left, [])
    }

    func testSignalHandlerSetsTheCancelFlag() {
        SBInstallCancelHandlers()
        XCTAssertFalse(SBCancelRequested())
        kill(getpid(), SIGTERM)
        XCTAssertTrue(SBCancelRequested())
        SBResetCancel()
    }

    func testActionableErrors() throws {
        let f = try Fixture()
        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)])
        func code(_ m: SessionMix) -> String? {
            do { _ = try f.render(m); return nil } catch let e as EngineError { return e.code } catch { return "\(error)" }
        }
        XCTAssertEqual(code(mix([strip("vox", inserts: [au("aufx:zzzz:zzzz", name: "Ghost")])])), "plugin-missing")
        XCTAssertEqual(code(mix([strip("vox", inserts: [au("aufx:lpas:appl", name: "LP", state: "%%%")])])), "plugin-state")
        XCTAssertEqual(code(mix([strip("other")])), "invalid-mix")

        try FileManager.default.removeItem(at: f.dir.appendingPathComponent("vox.wav"))
        XCTAssertEqual(code(mix([strip("vox")])), "stem-missing")

        try f.writeSession([Tone(id: "vox", freq: 1000, amp: 0.5, stereo: false)], fileRate: 44_100)
        XCTAssertEqual(code(mix([strip("vox")])), "stem-format")

        XCTAssertThrowsError(try loadPlan(sessionDir: f.dir.appendingPathComponent("nope"), mixURL: f.dir.appendingPathComponent("mix.json"))) {
            XCTAssertEqual(($0 as? EngineError)?.code, "session-unreadable")
        }
        XCTAssertThrowsError(try loadPlan(sessionDir: f.dir, mixURL: f.dir.appendingPathComponent("missing.json"))) {
            XCTAssertEqual(($0 as? EngineError)?.code, "mix-unreadable")
        }
        try Data(#"{"version":1}"#.utf8).write(to: f.dir.appendingPathComponent("bad.json"))
        XCTAssertThrowsError(try loadPlan(sessionDir: f.dir, mixURL: f.dir.appendingPathComponent("bad.json"))) {
            XCTAssertEqual(($0 as? EngineError)?.code, "mix-unreadable")
            XCTAssertTrue(($0 as? EngineError)?.message.contains("tracks") == true, "\($0)")
        }
    }

    func testListsAppleBuiltInEffects() {
        let plugins = listPlugins()
        let ids = Set(plugins.map(\.componentId))
        for id in ["aufx:nbeq:appl", "aufx:dcmp:appl", "aufx:rvb2:appl", "aufx:dely:appl"] {
            XCTAssertTrue(ids.contains(id), "\(id) missing from \(ids)")
        }
        XCTAssertTrue(plugins.allSatisfy { $0.componentId.hasPrefix("aufx:") || $0.componentId.hasPrefix("aumf:") })
        XCTAssertTrue(insertSupportsMono("aufx:zzzz:zzzz"), "unknown components defer to the missing-plugin error")
        XCTAssertTrue(insertSupportsMono("garbage"))
    }

    func testMatrixGainsCanChangeLive() throws {
        let (_, m) = try makeMatrixNode(MatrixSpec(inputs: [2], outputChannels: 2, gains: [[[1, 0], [0, 1]]]), sampleRate: 48_000)
        m.setGains([[[0.5, 0], [0, 0.5]]])
        XCTAssertEqual(m.spec.gains[0][0][0], 0.5)
        XCTAssertEqual(m.inputBusses.count, 1)
    }
}
