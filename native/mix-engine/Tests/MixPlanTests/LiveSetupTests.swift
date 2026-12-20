// SPDX-License-Identifier: MIT
// Pure tests for the live (record + processed print) command: argv, the
// stream.py-compatible session layout, device output routing, live gain
// hot-swap, stdin control lines, meters and latency math. No AVFoundation.
import XCTest
@testable import MixPlan

private let eps: Float = 1e-6

private func strip(_ id: String, gainDb: Double = 0, pan: Double = 0, mute: Bool = false, solo: Bool = false,
                   destination: String = mainBusId, sends: [MixSend] = [], inserts: [MixInsert] = []) -> MixTrackStrip {
    MixTrackStrip(trackId: id, gainDb: gainDb, pan: pan, mute: mute, solo: solo, destination: destination,
                  sends: sends, inserts: inserts, directOut: nil)
}

private func bus(_ id: String, kind: MixBus.Kind, output: MixBus.Output = .main, print: Bool = false,
                 inserts: [MixInsert] = []) -> MixBus {
    MixBus(id: id, name: id.uppercased(), kind: kind, gainDb: 0, mute: false, output: output, inserts: inserts, print: print)
}

private func session(_ kinds: [SessionTrack.Kind]) -> SessionManifest {
    SessionManifest(sampleRate: 48_000, tracks: kinds.enumerated().map {
        SessionTrack(id: "t\($0.offset + 1)", label: "T\($0.offset + 1)", kind: $0.element, file: "t\($0.offset + 1).wav")
    })
}

private func mix(_ tracks: [MixTrackStrip], buses: [MixBus] = [], mainOutput: [Int] = [0, 1]) -> SessionMix {
    SessionMix(version: mixModelVersion, tracks: tracks, buses: buses,
               main: MixMain(gainDb: 0, mute: false, output: mainOutput, inserts: []))
}

private func livePlan(_ m: SessionMix, _ s: SessionManifest) throws -> MixPlan {
    try buildMixPlan(mix: m, session: s, insertSupportsMono: { _ in true }, liveOutputs: true)
}

final class LiveCommandLineTests: XCTestCase {
    func testParsesTheLiveCommandWithDefaults() throws {
        let cmd = try parseCommandLine(["live", "--session", "/take/inputs-1", "--channels", "0,2-3"])
        guard case .live(let r) = cmd else { return XCTFail("\(cmd)") }
        XCTAssertEqual(r.sessionDir, "/take/inputs-1")
        XCTAssertEqual(r.channels, "0,2-3")
        XCTAssertNil(r.mixPath)
        XCTAssertNil(r.device)
        XCTAssertNil(r.inputFile)
        XCTAssertEqual(r.labels, [])
        XCTAssertFalse(r.playOut)
        XCTAssertFalse(r.pace)
        XCTAssertNil(r.bufferFrames)
        XCTAssertEqual(r.meterInterval, defaultMeterInterval, accuracy: 1e-9)
        XCTAssertFalse(r.inProcess)
        XCTAssertNil(r.printDir)
        XCTAssertNil(r.outputFile)
        XCTAssertNil(r.outputChannels)
    }

    func testFileBackedOutputCaptureOptions() throws {
        let cmd = try parseCommandLine(["live", "--session", "/s", "--channels", "0", "--input-file", "/in.wav",
                                        "--print-dir", "/take/print", "--output-file", "/out.wav", "--output-channels", "4"])
        guard case .live(let r) = cmd else { return XCTFail() }
        XCTAssertEqual(r.printDir, "/take/print")
        XCTAssertEqual(r.outputFile, "/out.wav")
        XCTAssertEqual(r.outputChannels, 4)
        let base = ["live", "--session", "/s", "--channels", "0"]
        XCTAssertThrowsError(try parseCommandLine(base + ["--output-file", "/o.wav", "--output-channels", "2"])) {
            XCTAssertTrue("\($0)".contains("--input-file"))
        }
        XCTAssertThrowsError(try parseCommandLine(base + ["--input-file", "/i.wav", "--output-file", "/o.wav"])) {
            XCTAssertTrue("\($0)".contains("--output-channels"))
        }
        XCTAssertThrowsError(try parseCommandLine(base + ["--input-file", "/i.wav", "--output-file", "/o.wav", "--output-channels", "0"]))
    }

    func testParsesEveryLiveOption() throws {
        let cmd = try parseCommandLine(["live", "--session", "/s", "--channels", "0", "--mix", "/s/mix.json",
                                        "--device", "M32 Card", "--labels", #"["Kick"]"#, "--play-out", "--buffer", "128",
                                        "--meter-interval", "0.25", "--input-file", "/f.wav", "--pace", "--in-process"])
        guard case .live(let r) = cmd else { return XCTFail() }
        XCTAssertEqual(r.mixPath, "/s/mix.json")
        XCTAssertEqual(r.device, "M32 Card")
        XCTAssertEqual(r.labels, ["Kick"])
        XCTAssertTrue(r.playOut)
        XCTAssertEqual(r.bufferFrames, 128)
        XCTAssertEqual(r.meterInterval, 0.25, accuracy: 1e-9)
        XCTAssertEqual(r.inputFile, "/f.wav")
        XCTAssertTrue(r.pace)
        XCTAssertTrue(r.inProcess)
    }

    func testLiveNeedsASessionAndChannels() {
        XCTAssertThrowsError(try parseCommandLine(["live", "--channels", "0"])) {
            XCTAssertTrue("\($0)".contains("--session"))
        }
        XCTAssertThrowsError(try parseCommandLine(["live", "--session", "/s"])) {
            XCTAssertTrue("\($0)".contains("--channels"))
        }
    }

    func testRejectsBadLiveValues() {
        let base = ["live", "--session", "/s", "--channels", "0"]
        XCTAssertThrowsError(try parseCommandLine(base + ["--buffer", "0"]))
        XCTAssertThrowsError(try parseCommandLine(base + ["--buffer", "\(maxLiveBufferFrames + 1)"]))
        XCTAssertThrowsError(try parseCommandLine(base + ["--meter-interval", "0.001"]))
        XCTAssertThrowsError(try parseCommandLine(base + ["--labels", "{}"])) {
            XCTAssertTrue("\($0)".contains("JSON array"))
        }
        XCTAssertThrowsError(try parseCommandLine(base + ["--bogus"]))
        XCTAssertThrowsError(try parseCommandLine(base + ["--device"]))
    }
}

final class LiveTrackTests: XCTestCase {
    func testParsesMonoAndStereoTokensWithLabels() throws {
        let tracks = try parseLiveTracks("0, 2-3,5", labels: ["Kick", "", "  Vox  "], inputChannels: 8)
        XCTAssertEqual(tracks, [
            LiveTrackSpec(channels: [0], label: "Kick"),
            LiveTrackSpec(channels: [2, 3], label: ""),
            LiveTrackSpec(channels: [5], label: "Vox"),
        ])
    }

    func testRejectsBadOrOutOfRangeTokens() {
        XCTAssertThrowsError(try parseLiveTracks("0,8", labels: [], inputChannels: 8)) {
            XCTAssertTrue("\($0)".contains("8 input channels"))
        }
        XCTAssertThrowsError(try parseLiveTracks("1-2-3", labels: [], inputChannels: 8))
        XCTAssertThrowsError(try parseLiveTracks("x", labels: [], inputChannels: 8))
        XCTAssertThrowsError(try parseLiveTracks("", labels: [], inputChannels: 8))
        XCTAssertThrowsError(try parseLiveTracks("0,0", labels: [], inputChannels: 8)) {
            XCTAssertTrue("\($0)".contains("twice"))
        }
    }

    func testStemNamesMatchStreamPy() {
        XCTAssertEqual(slugify("CH02+CH03"), "ch02-ch03")
        XCTAssertEqual(slugify("!!!"), "strip")
        XCTAssertEqual(slugify(String(repeating: "a", count: 100)).count, 64)
        XCTAssertEqual(stripName([0]), "CH01")
        XCTAssertEqual(stripName([1, 2]), "CH02+CH03")
        let names = stemFileNames([LiveTrackSpec(channels: [0], label: "Kick"), LiveTrackSpec(channels: [1, 2], label: "../.."),
                                   LiveTrackSpec(channels: [3], label: "Kick")],
                                  taken: ["03-kick.wav"])
        XCTAssertEqual(names, ["01-kick.wav", "02-ch02-ch03.wav", "03-kick-2.wav"])
    }

    func testLiveSessionUsesStreamPyIdsLabelsAndKinds() {
        let s = liveSession(tracks: [LiveTrackSpec(channels: [0], label: "Kick"), LiveTrackSpec(channels: [4, 5], label: "")],
                            sampleRate: 44_100, taken: [])
        XCTAssertEqual(s.manifest.sampleRate, 44_100)
        XCTAssertEqual(s.manifest.tracks, [
            SessionTrack(id: "t1", label: "Kick", kind: .mono, file: "01-kick.wav"),
            SessionTrack(id: "t2", label: "CH05+CH06", kind: .stereo, file: "02-ch05-ch06.wav"),
        ])
        XCTAssertEqual(s.sourceChannels, [[0], [4, 5]])
    }

    func testSessionJsonHasTheStreamPyShape() throws {
        let s = liveSession(tracks: [LiveTrackSpec(channels: [2, 3], label: "Keys")], sampleRate: 48_000, taken: [])
        let data = sessionJSON(name: "inputs-1", createdAt: "2026-12-20T10:00:00.000Z", live: s, frames: 480)
        let obj = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        XCTAssertEqual(obj["name"] as? String, "inputs-1")
        XCTAssertEqual(obj["createdAt"] as? String, "2026-12-20T10:00:00.000Z")
        XCTAssertEqual(obj["sampleRate"] as? Int, 48_000)
        let t = (obj["tracks"] as! [[String: Any]])[0]
        XCTAssertEqual(t["id"] as? String, "t1")
        XCTAssertEqual(t["label"] as? String, "Keys")
        XCTAssertEqual(t["kind"] as? String, "stereo")
        XCTAssertEqual(t["sourceChannels"] as? [Int], [2, 3])
        XCTAssertEqual(t["file"] as? String, "01-keys.wav")
        XCTAssertEqual(t["frames"] as? Int, 480)
        // And the engine's own reader accepts it.
        XCTAssertEqual(try SessionManifest.decode(data), s.manifest)
    }

    func testDefaultMixSendsEveryTrackToMain() {
        let m = defaultSessionMix(session([.mono, .stereo]))
        XCTAssertEqual(m.tracks.map(\.trackId), ["t1", "t2"])
        XCTAssertTrue(m.tracks.allSatisfy { $0.destination == mainBusId && $0.gainDb == 0 && $0.pan == 0 })
        XCTAssertEqual(m.main.output, [0, 1])
        XCTAssertTrue(validateSessionMix(m, session([.mono, .stereo])).isEmpty)
    }
}

final class LivePlanTests: XCTestCase {
    func testOfflinePlansHaveNoDeviceFeeds() throws {
        let p = try buildMixPlan(mix: mix([strip("t1")], buses: [bus("mon", kind: .aux, output: .device([2, 3]))]),
                                 session: session([.mono]), insertSupportsMono: { _ in true })
        XCTAssertEqual(p.deviceFeeds, [])
        XCTAssertEqual(p.outputChannelCount, 2)
    }

    func testLivePlansPackDeviceBusesAfterThePrintedOnes() throws {
        let m = mix([strip("t1", sends: [MixSend(busId: "mon", levelDb: 0, timing: .pre)]), strip("t2", destination: "drums")],
                    buses: [bus("mon", kind: .aux, output: .device([4])), bus("drums", kind: .group, print: true),
                            bus("ears", kind: .aux, output: .device([6, 7]), print: true)],
                    mainOutput: [0, 1])
        let p = try livePlan(m, session([.mono, .mono]))
        XCTAssertEqual(p.outputs.map(\.id), ["main", "drums", "ears"], "only printed outputs become files")
        XCTAssertEqual(p.outputChannelCount, 8)
        XCTAssertEqual(p.deviceFeeds, [
            DeviceFeed(id: "main", packOffset: 0, deviceChannels: [0, 1]),
            DeviceFeed(id: "ears", packOffset: 4, deviceChannels: [6, 7]),
            DeviceFeed(id: "mon", packOffset: 6, deviceChannels: [4]),
        ])
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "bus:mon:fader", to: "out", toBus: 3, channels: 2)))
    }

    func testDeviceRoutesMapPairsAndFoldMonoOutputs() throws {
        let m = mix([strip("t1", sends: [MixSend(busId: "mon", levelDb: 0, timing: .post)])],
                    buses: [bus("mon", kind: .aux, output: .device([4]))], mainOutput: [0, 1])
        let p = try livePlan(m, session([.mono]))
        let (routes, warnings) = deviceOutputRoutes(p, outputChannels: 8)
        XCTAssertEqual(warnings, [])
        XCTAssertEqual(routes, [
            OutputRoute(packChannel: 0, deviceChannel: 0, gain: 1),
            OutputRoute(packChannel: 1, deviceChannel: 1, gain: 1),
            OutputRoute(packChannel: 2, deviceChannel: 4, gain: 0.5),
            OutputRoute(packChannel: 3, deviceChannel: 4, gain: 0.5),
        ])
    }

    func testDeviceRoutesSkipChannelsTheDeviceDoesNotHave() throws {
        let p = try livePlan(mix([strip("t1")], mainOutput: [30, 31]), session([.mono]))
        let (routes, warnings) = deviceOutputRoutes(p, outputChannels: 2)
        XCTAssertEqual(routes, [])
        XCTAssertEqual(warnings, ["Main is routed to output 31–32, but the device has 2 outputs — pick outputs the interface has."])
    }

    func testGainOnlyChangesUpdateMatricesInPlace() throws {
        let s = session([.mono, .stereo])
        let before = try livePlan(mix([strip("t1"), strip("t2")]), s)
        let after = try livePlan(mix([strip("t1", gainDb: -6, pan: 0.5), strip("t2", mute: true)]), s)
        let updates = try XCTUnwrap(liveGainUpdates(from: before, to: after))
        XCTAssertEqual(Set(updates.keys), ["track:t1:fader", "track:t2:fader"])
        let (l, r) = panGains(0.5)
        XCTAssertEqual(updates["track:t1:fader"]![0][0][0], Float(dbToGain(-6)) * l, accuracy: eps)
        XCTAssertEqual(updates["track:t1:fader"]![0][1][0], Float(dbToGain(-6)) * r, accuracy: eps)
        XCTAssertEqual(updates["track:t2:fader"]![0], [[0, 0], [0, 0]])
    }

    func testUnchangedMixHasNoUpdates() throws {
        let s = session([.mono])
        let p = try livePlan(mix([strip("t1")]), s)
        XCTAssertEqual(liveGainUpdates(from: p, to: p), [:])
    }

    func testTopologyChangesNeedARebuild() throws {
        let s = session([.mono, .mono])
        let flat = try livePlan(mix([strip("t1"), strip("t2")], buses: [bus("g", kind: .group)]), s)
        let grouped = try livePlan(mix([strip("t1", destination: "g"), strip("t2")], buses: [bus("g", kind: .group)]), s)
        XCTAssertNil(liveGainUpdates(from: flat, to: grouped))
        let withInsert = try livePlan(mix([strip("t1", inserts: [MixInsert(kind: "au", componentId: "aufx:lpas:appl", name: "LP", bypass: false, state: nil)]), strip("t2")],
                                          buses: [bus("g", kind: .group)]), s)
        XCTAssertNil(liveGainUpdates(from: flat, to: withInsert))
    }

    func testPrintLayoutMustStayTheSameForATake() throws {
        let s = session([.mono])
        let a = try livePlan(mix([strip("t1")], buses: [bus("g", kind: .group, print: true)]), s)
        let b = try livePlan(mix([strip("t1")], buses: [bus("g", kind: .group)]), s)
        XCTAssertNil(printLayoutChange(from: a, to: a))
        XCTAssertEqual(printLayoutChange(from: a, to: b),
                       "The printed buses cannot change while recording (was Main, G; now Main) — stop the take to change what is printed.")
    }

    func testWorstPathLatencySumsInsertsAlongTheLongestPath() throws {
        let lp = MixInsert(kind: "au", componentId: "aufx:lpas:appl", name: "LP", bypass: false, state: nil)
        let m = mix([strip("t1", destination: "g", inserts: [lp, lp]), strip("t2")],
                    buses: [bus("g", kind: .group, inserts: [lp])])
        let p = try livePlan(m, session([.mono, .mono]))
        let latency = ["track:t1:insert:0": 0.001, "track:t1:insert:1": 0.002, "bus:g:insert:0": 0.004]
        XCTAssertEqual(worstPathLatency(p, nodeLatency: latency), 0.007, accuracy: 1e-9)
        XCTAssertEqual(worstPathLatency(p, nodeLatency: [:]), 0, accuracy: 1e-12)
    }
}

final class LiveControlTests: XCTestCase {
    func testParsesSetMixAndStop() throws {
        let line = #"{"cmd":"set-mix","mix":{"version":1,"tracks":[],"buses":[],"main":{"gainDb":0,"mute":false,"output":[0,1],"inserts":[]}}}"#
        guard case .setMix(let m) = try parseControlLine(line) else { return XCTFail() }
        XCTAssertEqual(m.main.output, [0, 1])
        XCTAssertEqual(try parseControlLine(#"{"cmd":"stop"}"#), .stop)
    }

    func testRejectsUnknownOrMalformedLines() {
        XCTAssertThrowsError(try parseControlLine("not json"))
        XCTAssertThrowsError(try parseControlLine(#"{"cmd":"dance"}"#)) { XCTAssertTrue("\($0)".contains("dance")) }
        XCTAssertThrowsError(try parseControlLine(#"{"cmd":"set-mix"}"#)) { XCTAssertTrue("\($0)".contains("mix")) }
        XCTAssertThrowsError(try parseControlLine(#"{"cmd":"set-mix","mix":{"version":1}}"#))
    }
}

final class LiveMeterTests: XCTestCase {
    func testLevelDbFloorsSilence() {
        XCTAssertEqual(levelDb(1), 0, accuracy: 1e-9)
        XCTAssertEqual(levelDb(0.5), -6.0206, accuracy: 1e-3)
        XCTAssertEqual(levelDb(0), meterFloorDb)
        XCTAssertEqual(levelDb(1e-12), meterFloorDb)
    }

    func testLevelAccumulatorTracksPeakAndRms() {
        var acc = LevelAccumulator()
        acc.add([0.5, -1, 0.5, 0])
        XCTAssertEqual(acc.peak, 1, accuracy: eps)
        XCTAssertEqual(acc.rms, Float(sqrt(1.5 / 4)), accuracy: eps)
        acc.add(sample: -2)
        XCTAssertEqual(acc.peak, 2, accuracy: eps)
        XCTAssertEqual(acc.rms, Float(sqrt(5.5 / 5)), accuracy: eps)
        acc.reset()
        XCTAssertEqual(acc.peak, 0)
        XCTAssertEqual(acc.rms, 0)
    }

    func testLatencyReportAddsBothSidesAndPlugins() {
        let r = latencyReport(sampleRate: 48_000, bufferFrames: 256, inputDeviceFrames: 48, outputDeviceFrames: 96, pluginSeconds: 0.002)
        XCTAssertEqual(r.inputMs, 1000.0 * (256 + 48) / 48_000, accuracy: 1e-6)
        XCTAssertEqual(r.outputMs!, 1000.0 * (256 + 96) / 48_000, accuracy: 1e-6)
        XCTAssertEqual(r.pluginMs, 2, accuracy: 1e-9)
        XCTAssertEqual(r.roundTripMs!, r.inputMs + r.outputMs! + 2, accuracy: 1e-6)
        let inputOnly = latencyReport(sampleRate: 48_000, bufferFrames: 256, inputDeviceFrames: 48, outputDeviceFrames: nil, pluginSeconds: 0)
        XCTAssertNil(inputOnly.outputMs)
        XCTAssertNil(inputOnly.roundTripMs)
    }
}

final class LiveEventTests: XCTestCase {
    private func obj(_ e: EngineEvent) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: Data(encodeEvent(e).utf8)) as! [String: Any]
    }

    func testStartedEvent() throws {
        let e = try obj(.started(LiveStarted(device: "M32", sampleRate: 48_000, bufferFrames: 256, inputChannels: 32,
                                             outputChannels: 32, playOut: true,
                                             stems: [RenderedFile(id: "t1", path: "/s/01-kick.wav")],
                                             prints: [RenderedFile(id: "main", path: "/s/print/main.wav")],
                                             latency: latencyReport(sampleRate: 48_000, bufferFrames: 256, inputDeviceFrames: 0,
                                                                    outputDeviceFrames: 0, pluginSeconds: 0))))
        XCTAssertEqual(e["type"] as? String, "started")
        XCTAssertEqual(e["device"] as? String, "M32")
        XCTAssertEqual(e["playOut"] as? Bool, true)
        XCTAssertEqual((e["stems"] as! [[String: String]])[0]["id"], "t1")
        XCTAssertEqual((e["prints"] as! [[String: String]])[0]["path"], "/s/print/main.wav")
        let latency = e["latency"] as! [String: Any]
        XCTAssertEqual(latency["inputMs"] as? Double, 5.3333)
        XCTAssertEqual(latency["roundTripMs"] as? Double, 10.6667)
    }

    func testMetersEvent() throws {
        let e = try obj(.meters(tracks: [LiveLevel(id: "t1", peakDb: -6.02, rmsDb: -9)], buses: [LiveLevel(id: "main", peakDb: -120, rmsDb: -120)],
                                load: LiveLoad(average: 0.12345, peak: 0.5)))
        XCTAssertEqual(e["type"] as? String, "meters")
        XCTAssertEqual((e["tracks"] as! [[String: Any]])[0]["peakDb"] as? Double, -6.02)
        XCTAssertEqual((e["buses"] as! [[String: Any]])[0]["id"] as? String, "main")
        XCTAssertEqual((e["load"] as! [String: Any])["average"] as? Double, 0.1235)
    }

    func testXrunMixAppliedAndStoppedEvents() throws {
        let x = try obj(.xrun(LiveXruns(overloads: 1, renderErrors: 2, droppedFrames: 512)))
        XCTAssertEqual(x["type"] as? String, "xrun")
        XCTAssertEqual(x["droppedFrames"] as? Int, 512)
        XCTAssertEqual(try obj(.mixApplied(rebuilt: true))["rebuilt"] as? Bool, true)
        let s = try obj(.stopped(LiveStopped(stems: [RenderedFile(id: "t1", path: "/a.wav")], prints: [],
                                             sessionJson: "/s/session.json", frames: 48_000, seconds: 1,
                                             xruns: LiveXruns(overloads: 0, renderErrors: 0, droppedFrames: 0),
                                             load: LiveLoad(average: 0.1, peak: 0.2), cpuPercent: 12.5)))
        XCTAssertEqual(s["type"] as? String, "stopped")
        XCTAssertEqual(s["sessionJson"] as? String, "/s/session.json")
        XCTAssertEqual(s["frames"] as? Int, 48_000)
        XCTAssertEqual(s["cpuPercent"] as? Double, 12.5)
        XCTAssertEqual((s["xruns"] as! [String: Any])["overloads"] as? Int, 0)
    }
}
