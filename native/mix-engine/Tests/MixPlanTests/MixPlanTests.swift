// SPDX-License-Identifier: MIT
// Pure mix-plan layer tests (#1936): mix.json + session.json -> node/connection
// plan. No AVFoundation — these run anywhere `swift test` does.
import XCTest
@testable import MixPlan

private let eps: Float = 1e-6

private func manifest(_ tracks: [(String, SessionTrack.Kind)], rate: Int = 48_000) -> SessionManifest {
    SessionManifest(sampleRate: rate, tracks: tracks.map { SessionTrack(id: $0.0, label: $0.0, kind: $0.1, file: "\($0.0).wav") })
}

private func strip(_ id: String, gainDb: Double = 0, pan: Double = 0, mute: Bool = false, solo: Bool = false,
                   destination: String = mainBusId, sends: [MixSend] = [], inserts: [MixInsert] = []) -> MixTrackStrip {
    MixTrackStrip(trackId: id, gainDb: gainDb, pan: pan, mute: mute, solo: solo, destination: destination,
                  sends: sends, inserts: inserts, directOut: nil)
}

private func bus(_ id: String, kind: MixBus.Kind, gainDb: Double = 0, mute: Bool = false,
                 output: MixBus.Output = .main, inserts: [MixInsert] = [], print: Bool = false) -> MixBus {
    MixBus(id: id, name: id.uppercased(), kind: kind, gainDb: gainDb, mute: mute, output: output, inserts: inserts, print: print)
}

private func mix(_ tracks: [MixTrackStrip], buses: [MixBus] = [], mainGainDb: Double = 0, mainMute: Bool = false,
                 mainInserts: [MixInsert] = []) -> SessionMix {
    SessionMix(version: mixModelVersion, tracks: tracks, buses: buses,
               main: MixMain(gainDb: mainGainDb, mute: mainMute, output: [0, 1], inserts: mainInserts))
}

private func insert(_ id: String = "aufx:lpas:appl", bypass: Bool = false, state: String? = nil) -> MixInsert {
    MixInsert(kind: "au", componentId: id, name: "Low Pass", bypass: bypass, state: state)
}

final class GainLawTests: XCTestCase {
    func testDbToGainMatchesSharedModel() {
        XCTAssertEqual(dbToGain(0), 1, accuracy: 1e-9)
        XCTAssertEqual(dbToGain(-6), 0.501187, accuracy: 1e-5)
        XCTAssertEqual(dbToGain(-144), 0)
        XCTAssertEqual(dbToGain(-200), 0)
    }

    func testConstantPowerPanLaw() {
        let c = panGains(0)
        XCTAssertEqual(c.0, Float(cos(Double.pi / 4)), accuracy: eps)
        XCTAssertEqual(c.1, Float(sin(Double.pi / 4)), accuracy: eps)
        XCTAssertEqual(panGains(-1).0, 1, accuracy: eps)
        XCTAssertEqual(panGains(-1).1, 0, accuracy: eps)
        XCTAssertEqual(panGains(1).1, 1, accuracy: eps)
        XCTAssertEqual(panGains(5).1, 1, accuracy: eps, "pan clamps to -1…1")
    }

    func testSoloInPlace() {
        let s = [strip("a", solo: true), strip("b"), strip("c", mute: true, solo: true)]
        XCTAssertEqual(effectiveTrackMutes(s), [false, true, true])
        XCTAssertEqual(effectiveTrackMutes([strip("a"), strip("b", mute: true)]), [false, true])
    }
}

final class DecodeTests: XCTestCase {
    func testDecodesMixJsonWithDeviceAndMainOutputs() throws {
        let json = """
        {"version":1,"tracks":[{"trackId":"t1","gainDb":-3,"pan":0.5,"mute":false,"solo":false,
          "destination":"drums","sends":[{"busId":"verb","levelDb":-10,"timing":"pre"}],
          "inserts":[{"kind":"au","componentId":"aufx:dcmp:appl","name":"Dyn","bypass":false,"state":"AAA="}],
          "directOut":[4]}],
         "buses":[{"id":"drums","name":"Drums","kind":"group","gainDb":0,"mute":false,"output":"main","inserts":[],"print":true},
                  {"id":"verb","name":"Verb","kind":"aux","gainDb":0,"mute":false,"output":[2,3],"inserts":[],"print":false}],
         "main":{"gainDb":0,"mute":false,"output":[0,1],"inserts":[]}}
        """
        let m = try JSONDecoder().decode(SessionMix.self, from: Data(json.utf8))
        XCTAssertEqual(m.tracks[0].sends[0].timing, .pre)
        XCTAssertEqual(m.tracks[0].directOut, [4])
        XCTAssertEqual(m.buses[0].output, .main)
        XCTAssertEqual(m.buses[1].output, .device([2, 3]))
        XCTAssertEqual(m.tracks[0].inserts[0].state, "AAA=")
    }

    func testRejectsAnUnknownBusOutputString() {
        let json = #"{"id":"x","name":"X","kind":"aux","gainDb":0,"mute":false,"output":"side","inserts":[],"print":false}"#
        XCTAssertThrowsError(try JSONDecoder().decode(MixBus.self, from: Data(json.utf8)))
    }

    func testManifestFallsBackToPositionalTrackIds() throws {
        let json = #"{"sampleRate":44100,"tracks":[{"label":"Kick","kind":"mono","file":"01.wav"},{"id":"keys","label":"Keys","kind":"stereo","file":"02.wav"}]}"#
        let m = try SessionManifest.decode(Data(json.utf8))
        XCTAssertEqual(m.sampleRate, 44_100)
        XCTAssertEqual(m.tracks.map(\.id), ["t1", "keys"])
        XCTAssertEqual(m.tracks[1].kind, .stereo)
    }

    func testManifestErrorsAreActionable() {
        XCTAssertThrowsError(try SessionManifest.decode(Data(#"{"tracks":[]}"#.utf8))) { err in
            XCTAssertTrue("\(err)".contains("sampleRate"), "\(err)")
        }
        XCTAssertThrowsError(try SessionManifest.decode(Data(#"{"sampleRate":48000,"tracks":[]}"#.utf8))) { err in
            XCTAssertTrue("\(err)".contains("no tracks"), "\(err)")
        }
        XCTAssertThrowsError(try SessionManifest.decode(Data(#"{"sampleRate":48000,"tracks":[{"label":"a","kind":"surround","file":"a.wav"}]}"#.utf8)))
        XCTAssertThrowsError(try SessionManifest.decode(Data("nope".utf8)))
    }
}

final class ValidationTests: XCTestCase {
    let session = manifest([("kick", .mono), ("keys", .stereo)])

    func testDefaultMixIsValid() {
        XCTAssertEqual(validateSessionMix(mix([strip("kick"), strip("keys")]), session), [])
    }

    func testRejectsWrongVersion() {
        var m = mix([strip("kick"), strip("keys")])
        m.version = 2
        XCTAssertEqual(validateSessionMix(m, session).first,
                       "mix.json must be an object with \"version\": 1 — re-save the mix from the Session tab.")
    }

    func testReportsEveryRoutingMistakeWithTheSharedMessages() {
        let m = mix([
            strip("kick", gainDb: 20, pan: 2, destination: "verb",
                  sends: [MixSend(busId: "drums", levelDb: 0, timing: .post), MixSend(busId: "ghost", levelDb: -200, timing: .pre)],
                  inserts: [insert("bad-id")]),
            strip("stray"),
        ], buses: [bus("drums", kind: .group, gainDb: 13), bus("verb", kind: .aux), bus("verb", kind: .aux),
                   bus("main", kind: .group), bus("out", kind: .aux, output: .device([0, 1, 2]))])
        let errs = validateSessionMix(m, session)
        let expected = [
            "Bus \"drums\" gain 13 dB is outside -144…12 dB — pull the fader into range.",
            "Bus id \"verb\" is used twice — rename one of them.",
            "Bus id \"main\" is reserved for the main mix — rename the bus.",
            "Bus \"out\" output must be \"main\" or a list of 1–2 device channels (0-based).",
            "Track \"keys\" has no mixer strip — add it or re-save the mix.",
            "Track \"kick\" gain 20 dB is outside -144…12 dB — pull the fader into range.",
            "Track \"kick\" pan 2 is outside -1…1 — re-centre the pan.",
            "Track \"kick\" feeds \"verb\", an aux bus — tracks feed Main or a group; reach an aux with a send.",
            "Track \"kick\" sends to \"drums\", a group — sends go to aux buses only.",
            "Track \"kick\" sends to bus \"ghost\", which does not exist — remove the send.",
            "Track \"kick\" send to \"ghost\" level -200 dB is outside -144…12 dB.",
            "Track \"kick\" insert \"Low Pass\" has an invalid Audio Unit id \"bad-id\" — expected type:subtype:manufacturer.",
            "Mixer strip \"stray\" does not match any track in the session — remove it.",
        ]
        for e in expected { XCTAssertTrue(errs.contains(e), "missing: \(e)\n got: \(errs)") }
    }

    func testMissingGroupAndBadDirectOutAndInsertKind() {
        var s = strip("kick", destination: "nowhere")
        s.directOut = []
        var bad = insert()
        bad.kind = "vst3"
        s.inserts = [bad]
        var m = mix([s, strip("keys")])
        m.main.output = [0, 1, 2]
        let errs = validateSessionMix(m, session)
        XCTAssertTrue(errs.contains("Track \"kick\" feeds bus \"nowhere\", which does not exist — pick Main or a group."), "\(errs)")
        XCTAssertTrue(errs.contains("Track \"kick\" direct out must be 1–2 device channels (0-based)."), "\(errs)")
        XCTAssertTrue(errs.contains("Track \"kick\" insert 1 kind must be \"au\"."), "\(errs)")
        XCTAssertTrue(errs.contains("Main output must be 1–2 device channels (0-based)."), "\(errs)")
    }

    func testComponentIdParsing() {
        XCTAssertEqual(AUComponentId(parse: "aufx:dcmp:appl"), AUComponentId(type: "aufx", subtype: "dcmp", manufacturer: "appl"))
        XCTAssertNil(AUComponentId(parse: "aufx:dcmp"))
        XCTAssertNil(AUComponentId(parse: "aufx:dc p:appl"))
        XCTAssertEqual(AUComponentId(parse: "aufx:dcmp:appl")?.string, "aufx:dcmp:appl")
        XCTAssertEqual(fourCC("aufx"), 0x6175_6678)
        XCTAssertEqual(fourCCString(0x6175_6678), "aufx")
    }
}

final class PlanTests: XCTestCase {
    let session = manifest([("kick", .mono), ("keys", .stereo)])

    private func plan(_ m: SessionMix, monoOK: @escaping (String) -> Bool = { _ in true }) throws -> MixPlan {
        try buildMixPlan(mix: m, session: session, insertSupportsMono: monoOK)
    }

    func testRejectsAnInvalidMixWithAllErrors() {
        XCTAssertThrowsError(try plan(mix([strip("kick")]))) { err in
            guard case MixPlanError.invalidMix(let errs) = err else { return XCTFail("\(err)") }
            XCTAssertEqual(errs, ["Track \"keys\" has no mixer strip — add it or re-save the mix."])
            XCTAssertTrue(err.localizedDescription.contains("keys"))
        }
    }

    func testDefaultMixWiresEveryTrackToMainAndOutputsMainOnly() throws {
        let p = try plan(mix([strip("kick", gainDb: -6, pan: -1), strip("keys")]))
        XCTAssertEqual(p.sampleRate, 48_000)
        XCTAssertEqual(p.outputs, [PlanOutput(id: "main", name: "Main", fileName: "main.wav", channelOffset: 0)])
        XCTAssertEqual(p.outputChannelCount, 2)
        XCTAssertEqual(p.sources.map(\.channels), [1, 2])

        let fader = try XCTUnwrap(p.node("track:kick:fader"))
        guard case .matrix(let m) = fader.kind else { return XCTFail() }
        XCTAssertEqual(m.inputs, [1])
        XCTAssertEqual(m.gains[0][0][0], Float(dbToGain(-6)), accuracy: eps)
        XCTAssertEqual(m.gains[0][1][0], 0, accuracy: eps)

        let keysFader = try XCTUnwrap(p.node("track:keys:fader"))
        guard case .matrix(let km) = keysFader.kind else { return XCTFail() }
        XCTAssertEqual(km.inputs, [2])
        // Stereo balance: each side scaled by its constant-power pan gain.
        XCTAssertEqual(km.gains[0][0][0], panGains(0).0, accuracy: eps)
        XCTAssertEqual(km.gains[0][0][1], 0, accuracy: eps)
        XCTAssertEqual(km.gains[0][1][1], panGains(0).1, accuracy: eps)

        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:src", to: "track:kick:fader", toBus: 0, channels: 1)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:fader", to: "main:sum", toBus: 0, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:keys:fader", to: "main:sum", toBus: 1, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "main:sum", to: "main:fader", toBus: 0, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "main:fader", to: "out", toBus: 0, channels: 2)))
        XCTAssertEqual(p.outputNodeId, "out")
    }

    func testMuteAndSoloZeroTheFaderButKeepTheNode() throws {
        let p = try plan(mix([strip("kick", solo: true), strip("keys")]))
        guard case .matrix(let m) = p.node("track:keys:fader")!.kind else { return XCTFail() }
        XCTAssertTrue(m.gains[0].flatMap { $0 }.allSatisfy { $0 == 0 })
        guard case .matrix(let k) = p.node("track:kick:fader")!.kind else { return XCTFail() }
        XCTAssertGreaterThan(k.gains[0][0][0], 0)
    }

    func testInsertsChainInOrderAndBypassIsCarried() throws {
        let p = try plan(mix([strip("kick", inserts: [insert("aufx:lpas:appl"), insert("aufx:dcmp:appl", bypass: true, state: "AA==")]), strip("keys")]))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:src", to: "track:kick:insert:0", toBus: 0, channels: 1)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:insert:0", to: "track:kick:insert:1", toBus: 0, channels: 1)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:insert:1", to: "track:kick:fader", toBus: 0, channels: 1)))
        guard case .insert(let ins) = p.node("track:kick:insert:1")!.kind else { return XCTFail() }
        XCTAssertEqual(ins.componentId, AUComponentId(parse: "aufx:dcmp:appl"))
        XCTAssertTrue(ins.bypass)
        XCTAssertEqual(ins.state, "AA==")
        XCTAssertEqual(ins.channels, 1)
        XCTAssertEqual(ins.owner, "Track \"kick\"")
    }

    func testMonoTrackWithAStereoOnlyInsertIsUpmixedFirst() throws {
        let p = try plan(mix([strip("kick", pan: 0.5, inserts: [insert("aufx:rvb2:appl")]), strip("keys")]),
                         monoOK: { $0 != "aufx:rvb2:appl" })
        guard case .matrix(let up) = p.node("track:kick:upmix")!.kind else { return XCTFail() }
        XCTAssertEqual(up.inputs, [1])
        XCTAssertEqual(up.gains[0], [[1], [1]])
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:upmix", to: "track:kick:insert:0", toBus: 0, channels: 2)))
        guard case .matrix(let f) = p.node("track:kick:fader")!.kind else { return XCTFail() }
        XCTAssertEqual(f.inputs, [2])
        // Dual-mono through the balance law lands exactly where a mono pan would.
        XCTAssertEqual(f.gains[0][0][0], panGains(0.5).0, accuracy: eps)
        XCTAssertEqual(f.gains[0][1][1], panGains(0.5).1, accuracy: eps)
    }

    func testGroupsSumIntoMainThroughTheirFader() throws {
        let p = try plan(mix([strip("kick", destination: "drums"), strip("keys")],
                             buses: [bus("drums", kind: .group, gainDb: -6, inserts: [insert()])]))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:fader", to: "bus:drums:sum", toBus: 0, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "bus:drums:sum", to: "bus:drums:insert:0", toBus: 0, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "bus:drums:insert:0", to: "bus:drums:fader", toBus: 0, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "bus:drums:fader", to: "main:sum", toBus: 1, channels: 2)))
        guard case .matrix(let f) = p.node("bus:drums:fader")!.kind else { return XCTFail() }
        XCTAssertEqual(f.gains[0][0][0], Float(dbToGain(-6)), accuracy: eps)
        XCTAssertEqual(f.gains[0][0][1], 0)
        // Main sum: keys (bus 0) then the drums group (bus 1).
        guard case .matrix(let ms) = p.node("main:sum")!.kind else { return XCTFail() }
        XCTAssertEqual(ms.inputs, [2, 2])
    }

    func testPreAndPostSendsTapTheRightPoints() throws {
        let p = try plan(mix([
            strip("kick", gainDb: -6, sends: [MixSend(busId: "verb", levelDb: -6, timing: .pre)]),
            strip("keys", sends: [MixSend(busId: "verb", levelDb: 0, timing: .post)]),
        ], buses: [bus("verb", kind: .aux)]))
        // Pre: from the post-insert point (the source, no inserts), unpanned, mono → both sides.
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:kick:src", to: "bus:verb:sum", toBus: 0, channels: 1)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "track:keys:fader", to: "bus:verb:sum", toBus: 1, channels: 2)))
        guard case .matrix(let s) = p.node("bus:verb:sum")!.kind else { return XCTFail() }
        XCTAssertEqual(s.inputs, [1, 2])
        XCTAssertEqual(s.gains[0][0][0], Float(dbToGain(-6)), accuracy: eps)
        XCTAssertEqual(s.gains[0][1][0], Float(dbToGain(-6)), accuracy: eps)
        XCTAssertEqual(s.gains[1], [[1, 0], [0, 1]])
        XCTAssertEqual(p.sendTaps, [
            SendTap(trackId: "kick", busId: "verb", node: "bus:verb:sum", bus: 0),
            SendTap(trackId: "keys", busId: "verb", node: "bus:verb:sum", bus: 1),
        ])
    }

    func testMutedTracksAlsoSilenceTheirPreSends() throws {
        let p = try plan(mix([strip("kick", mute: true, sends: [MixSend(busId: "verb", levelDb: 0, timing: .pre)]), strip("keys")],
                             buses: [bus("verb", kind: .aux)]))
        guard case .matrix(let s) = p.node("bus:verb:sum")!.kind else { return XCTFail() }
        XCTAssertEqual(s.gains[0], [[0], [0]])
    }

    func testPrintBusesAndDeviceOutputs() throws {
        let p = try plan(mix([strip("kick", destination: "drums"), strip("keys", sends: [MixSend(busId: "mon", levelDb: 0, timing: .pre)])],
                             buses: [bus("drums", kind: .group, print: true),
                                     bus("mon", kind: .aux, mute: true, output: .device([2, 3]), print: true)],
                             mainGainDb: -3, mainMute: true))
        XCTAssertEqual(p.outputs, [
            PlanOutput(id: "main", name: "Main", fileName: "main.wav", channelOffset: 0),
            PlanOutput(id: "drums", name: "DRUMS", fileName: "bus-drums.wav", channelOffset: 2),
            PlanOutput(id: "mon", name: "MON", fileName: "bus-mon.wav", channelOffset: 4),
        ])
        XCTAssertEqual(p.outputChannelCount, 6)
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "bus:drums:fader", to: "out", toBus: 1, channels: 2)))
        XCTAssertTrue(p.connections.contains(PlanConnection(from: "bus:mon:fader", to: "out", toBus: 2, channels: 2)))
        XCTAssertFalse(p.connections.contains { $0.from == "bus:mon:fader" && $0.to == "main:sum" },
                       "a device-output bus never reaches Main")
        guard case .matrix(let out) = p.node("out")!.kind else { return XCTFail() }
        XCTAssertEqual(out.inputs, [2, 2, 2])
        XCTAssertEqual(out.gains[1][2], [1, 0])
        XCTAssertEqual(out.gains[1][3], [0, 1])
        XCTAssertEqual(out.gains[2][4], [1, 0])
        guard case .matrix(let mf) = p.node("main:fader")!.kind, case .matrix(let monf) = p.node("bus:mon:fader")!.kind else { return XCTFail() }
        XCTAssertEqual(mf.gains[0], [[0, 0], [0, 0]], "main mute silences main")
        XCTAssertEqual(monf.gains[0], [[0, 0], [0, 0]])
    }

    func testSafeFileNamesForPrintBuses() {
        XCTAssertEqual(printFileName(busId: "drums"), "bus-drums.wav")
        XCTAssertEqual(printFileName(busId: "../Vox 1/"), "bus-Vox-1.wav")
        XCTAssertEqual(printFileName(busId: "///"), "bus-bus.wav")
    }

    func testPrintFileNamesNeverCollide() throws {
        let p = try plan(mix([strip("kick"), strip("keys")],
                             buses: [bus("a b", kind: .aux, print: true), bus("a-b", kind: .aux, print: true)]))
        XCTAssertEqual(p.outputs.map(\.fileName), ["main.wav", "bus-a-b.wav", "bus-a-b-2.wav"])
    }

    func testEmptyBusStillRendersAsASilentSum() throws {
        let p = try plan(mix([strip("kick"), strip("keys")], buses: [bus("verb", kind: .aux, print: true)]))
        guard case .matrix(let s) = p.node("bus:verb:sum")!.kind else { return XCTFail() }
        XCTAssertEqual(s.inputs, [])
        XCTAssertEqual(s.outputChannels, 2)
    }

    func testEveryConnectionReferencesAPlannedNodeAndBusIndexesAreDense() throws {
        let p = try plan(mix([
            strip("kick", destination: "drums", sends: [MixSend(busId: "verb", levelDb: -3, timing: .post)], inserts: [insert()]),
            strip("keys", sends: [MixSend(busId: "verb", levelDb: -3, timing: .pre)]),
        ], buses: [bus("drums", kind: .group), bus("verb", kind: .aux, inserts: [insert("aufx:rvb2:appl")], print: true)]))
        let ids = Set(p.nodes.map(\.id))
        for c in p.connections {
            XCTAssertTrue(ids.contains(c.from), c.from)
            XCTAssertTrue(ids.contains(c.to), c.to)
        }
        for n in p.nodes {
            guard case .matrix(let m) = n.kind else { continue }
            let incoming = p.connections.filter { $0.to == n.id }.map(\.toBus).sorted()
            XCTAssertEqual(incoming, Array(0..<m.inputs.count), n.id)
            for (i, c) in p.connections.filter({ $0.to == n.id }).enumerated() {
                _ = i
                XCTAssertEqual(m.inputs[c.toBus], c.channels, n.id)
            }
        }
        // Topological order: every connection goes from an earlier node to a later one.
        let order = Dictionary(uniqueKeysWithValues: p.nodes.enumerated().map { ($0.element.id, $0.offset) })
        for c in p.connections { XCTAssertLessThan(order[c.from]!, order[c.to]!, "\(c.from) -> \(c.to)") }
    }
}

final class CommandLineTests: XCTestCase {
    func testParsesListPlugins() throws {
        XCTAssertEqual(try parseCommandLine(["list-plugins"]), .listPlugins)
    }

    func testParsesRenderWithOptions() throws {
        XCTAssertEqual(try parseCommandLine(["render", "--session", "/s", "--mix", "/s/mix.json", "--out", "/o", "--tail", "2.5", "--in-process"]),
                       .render(RenderRequest(sessionDir: "/s", mixPath: "/s/mix.json", outDir: "/o", tailSeconds: 2.5, inProcess: true)))
        XCTAssertEqual(try parseCommandLine(["render", "--session", "/s", "--mix", "/m", "--out", "/o"]),
                       .render(RenderRequest(sessionDir: "/s", mixPath: "/m", outDir: "/o", tailSeconds: 0, inProcess: false)))
    }

    func testUsageErrorsAreActionable() {
        XCTAssertThrowsError(try parseCommandLine([])) { XCTAssertTrue("\($0)".contains("list-plugins")) }
        XCTAssertThrowsError(try parseCommandLine(["dance"])) { XCTAssertTrue("\($0)".contains("dance")) }
        XCTAssertThrowsError(try parseCommandLine(["render", "--session", "/s"])) { XCTAssertTrue("\($0)".contains("--mix")) }
        XCTAssertThrowsError(try parseCommandLine(["render", "--session"])) { XCTAssertTrue("\($0)".contains("--session needs a value")) }
        XCTAssertThrowsError(try parseCommandLine(["render", "--session", "/s", "--mix", "/m", "--out", "/o", "--tail", "-1"]))
        XCTAssertThrowsError(try parseCommandLine(["render", "--bogus", "x"])) { XCTAssertTrue("\($0)".contains("--bogus")) }
    }
}

final class EventTests: XCTestCase {
    func testEventsAreOneJsonObjectPerLine() throws {
        let line = encodeEvent(.progress(fraction: 0.5, renderedSeconds: 1.25))
        XCTAssertFalse(line.contains("\n"))
        let obj = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! [String: Any]
        XCTAssertEqual(obj["type"] as? String, "progress")
        XCTAssertEqual(obj["fraction"] as? Double, 0.5)
        XCTAssertEqual(obj["renderedSeconds"] as? Double, 1.25)
    }

    func testEveryEventShape() throws {
        func obj(_ e: EngineEvent) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: Data(encodeEvent(e).utf8)) as! [String: Any]
        }
        let plugins = try obj(.plugins([PluginInfo(componentId: "aufx:dcmp:appl", name: "AUDynamicsProcessor", manufacturer: "Apple", hasCustomView: true)]))
        let first = (plugins["plugins"] as! [[String: Any]])[0]
        XCTAssertEqual(first["componentId"] as? String, "aufx:dcmp:appl")
        XCTAssertEqual(first["hasCustomView"] as? Bool, true)
        let start = try obj(.start(durationSeconds: 2, sampleRate: 48_000, outputs: ["main", "drums"]))
        XCTAssertEqual(start["outputs"] as? [String], ["main", "drums"])
        let done = try obj(.done(outputs: [RenderedFile(id: "main", path: "/o/main.wav")], seconds: 2))
        XCTAssertEqual((done["outputs"] as! [[String: String]])[0]["path"], "/o/main.wav")
        XCTAssertEqual(try obj(.warning("w"))["message"] as? String, "w")
        XCTAssertEqual(try obj(.cancelled)["type"] as? String, "cancelled")
        let err = try obj(.error(code: "plugin-missing", message: "Install it."))
        XCTAssertEqual(err["code"] as? String, "plugin-missing")
        XCTAssertEqual(err["message"] as? String, "Install it.")
    }
}

final class NumberFormatTests: XCTestCase {
    func testFormatsNumbersLikeJavaScriptSoMessagesMatchTheSharedValidator() {
        XCTAssertEqual(jsNumber(13), "13")
        XCTAssertEqual(jsNumber(-200), "-200")
        XCTAssertEqual(jsNumber(0.5), "0.5")
        XCTAssertEqual(jsNumber(-12.25), "-12.25")
        XCTAssertEqual(jsNumber(.nan), "NaN")
    }
}
