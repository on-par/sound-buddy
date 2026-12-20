// SPDX-License-Identifier: MIT
// The pure "mix plan" layer (ADR-0171): SessionMix + session.json -> a list of
// nodes and connections that any AVAudioEngine wiring (offline render today,
// live playback and the recording print later) can attach as-is. No
// AVFoundation here, so every routing rule is unit-tested as data.
//
// Per track:  source ─▶ [upmix] ─▶ inserts… ─▶ (pre-send tap) ─▶ fader+pan ─▶ (post-send tap) ─▶ destination sum
// Per bus:    sum ─▶ inserts… ─▶ fader ─▶ main sum (output "main") and/or the print output
// Main:       sum ─▶ inserts… ─▶ fader ─▶ output 0
//
// Every gain stage is a `matrix` node: N input buses, each with its own
// [out][in] gain matrix, summed into `outputChannels`. Summing points are
// matrices too, so a send's level is the gain on its input of the aux sum.
// The final `out` matrix packs Main plus every printed bus side by side into
// one multichannel output, so one render pass produces every WAV.
import Foundation

public struct MatrixSpec: Equatable {
    /// Channel count of each input bus, in bus order.
    public var inputs: [Int]
    public var outputChannels: Int
    /// gains[bus][out][in].
    public var gains: [[[Float]]]
    public init(inputs: [Int], outputChannels: Int, gains: [[[Float]]]) {
        self.inputs = inputs; self.outputChannels = outputChannels; self.gains = gains
    }
}

public struct InsertSpec: Equatable {
    public var componentId: AUComponentId
    public var name: String
    public var bypass: Bool
    public var state: String?
    public var channels: Int
    /// Who owns the insert, for error messages: `Track "kick"`, `Bus "drums"`, `Main`.
    public var owner: String
    public init(componentId: AUComponentId, name: String, bypass: Bool, state: String?, channels: Int, owner: String) {
        self.componentId = componentId; self.name = name; self.bypass = bypass; self.state = state
        self.channels = channels; self.owner = owner
    }
}

public enum PlanNodeKind: Equatable {
    case source(trackIndex: Int)
    case insert(InsertSpec)
    case matrix(MatrixSpec)
}

public struct PlanNode: Equatable {
    public var id: String
    public var kind: PlanNodeKind
}

public struct PlanConnection: Equatable {
    public var from: String
    public var to: String
    public var toBus: Int
    public var channels: Int
    public init(from: String, to: String, toBus: Int, channels: Int) {
        self.from = from; self.to = to; self.toBus = toBus; self.channels = channels
    }
}

public struct PlanSource: Equatable {
    public var trackId: String
    public var file: String
    public var channels: Int
    public var nodeId: String
}

public struct PlanOutput: Equatable {
    public var id: String
    public var name: String
    public var fileName: String
    public var channelOffset: Int
    public init(id: String, name: String, fileName: String, channelOffset: Int) {
        self.id = id; self.name = name; self.fileName = fileName; self.channelOffset = channelOffset
    }
}

/// A pack pair a live engine sends to device output channels (ADR-0171:
/// Main to `main.output`, a bus to its `.device` channels).
public struct DeviceFeed: Equatable {
    public var id: String
    public var packOffset: Int
    public var deviceChannels: [Int]
    public init(id: String, packOffset: Int, deviceChannels: [Int]) {
        self.id = id; self.packOffset = packOffset; self.deviceChannels = deviceChannels
    }
}

/// Where a track's send lands, so a live engine can change its level later.
public struct SendTap: Equatable {
    public var trackId: String
    public var busId: String
    public var node: String
    public var bus: Int
}

public struct MixPlan: Equatable {
    public var sampleRate: Int
    /// Topologically ordered: every connection goes from an earlier node to a later one.
    public var nodes: [PlanNode]
    public var connections: [PlanConnection]
    public var sources: [PlanSource]
    public var outputs: [PlanOutput]
    public var outputChannelCount: Int
    public var outputNodeId: String
    public var sendTaps: [SendTap]
    /// Live plans only: what goes to the device outputs. Empty offline.
    public var deviceFeeds: [DeviceFeed] = []

    public func node(_ id: String) -> PlanNode? { nodes.first { $0.id == id } }
}

public enum MixPlanError: Error, LocalizedError, Equatable {
    case invalidMix([String])
    public var errorDescription: String? {
        switch self {
        case .invalidMix(let errs): return "mix.json is not valid for this session: " + errs.joined(separator: " ")
        }
    }
}

/// "bus-<id>.wav" with the id reduced to filename-safe characters.
public func printFileName(busId: String) -> String {
    var out = ""
    for ch in busId.unicodeScalars {
        let ok = CharacterSet.alphanumerics.contains(ch) && ch.isASCII || ch == "_" || ch == "-"
        let c: Character = ok ? Character(ch) : "-"
        if c == "-" && out.hasSuffix("-") { continue }
        out.append(c)
    }
    let trimmed = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    return "bus-\(trimmed.isEmpty ? "bus" : trimmed).wav"
}

private let identity2: [[Float]] = [[1, 0], [0, 1]]
private let silent2: [[Float]] = [[0, 0], [0, 0]]

private func scaled(_ m: [[Float]], _ g: Float) -> [[Float]] { m.map { $0.map { $0 * g } } }

/// A mono (1-in) or stereo (2-in) tap spread onto a stereo bus at unity, unpanned.
private func spread(_ channels: Int, _ g: Float) -> [[Float]] {
    channels == 1 ? [[g], [g]] : [[g, 0], [0, g]]
}

/// Fader + pan for a track tap of `channels`: constant-power pan for mono,
/// the same law applied per side (balance) for stereo.
private func faderPan(_ channels: Int, gain: Float, pan: Double) -> [[Float]] {
    let (l, r) = panGains(pan)
    return channels == 1 ? [[gain * l], [gain * r]] : [[gain * l, 0], [0, gain * r]]
}

/// Accumulates matrix inputs as connections are added, so bus indexes stay dense.
private struct Builder {
    var nodes: [PlanNode] = []
    var connections: [PlanConnection] = []
    var pendingInputs: [String: (inputs: [Int], gains: [[[Float]]])] = [:]

    mutating func add(_ id: String, _ kind: PlanNodeKind) { nodes.append(PlanNode(id: id, kind: kind)) }

    mutating func connect(_ from: String, _ to: String, channels: Int) {
        connections.append(PlanConnection(from: from, to: to, toBus: 0, channels: channels))
    }

    /// Feed a summing matrix; returns the input bus index used.
    @discardableResult
    mutating func feed(_ from: String, into sum: String, channels: Int, gains: [[Float]]) -> Int {
        var entry = pendingInputs[sum] ?? ([], [])
        let bus = entry.inputs.count
        entry.inputs.append(channels)
        entry.gains.append(gains)
        pendingInputs[sum] = entry
        connections.append(PlanConnection(from: from, to: sum, toBus: bus, channels: channels))
        return bus
    }

    /// Place a summing matrix whose inputs were collected by `feed`.
    mutating func addSum(_ id: String, outputChannels: Int) {
        let e = pendingInputs[id] ?? ([], [])
        add(id, .matrix(MatrixSpec(inputs: e.inputs, outputChannels: outputChannels, gains: e.gains)))
    }

    /// Chain inserts after `from`; returns the last node id.
    mutating func chain(_ prefix: String, _ inserts: [MixInsert], from: String, channels: Int, owner: String) -> String {
        var last = from
        for (i, ins) in inserts.enumerated() {
            let id = "\(prefix):insert:\(i)"
            // Validated already, so the id parses.
            let cid = AUComponentId(parse: ins.componentId)!
            add(id, .insert(InsertSpec(componentId: cid, name: ins.name, bypass: ins.bypass, state: ins.state,
                                       channels: channels, owner: owner)))
            connect(last, id, channels: channels)
            last = id
        }
        return last
    }
}

/// Builds the plan. `insertSupportsMono` answers whether an AU (by component
/// id string) can run 1-in/1-out; a mono track whose chain has one that
/// cannot is upmixed to dual-mono before its inserts.
///
/// `liveOutputs` (the live record engine): buses routed to device channels
/// that are not printed also get a pack pair, after the printed ones, and the
/// plan lists every device feed. Offline plans leave both out.
public func buildMixPlan(mix: SessionMix, session: SessionManifest,
                         insertSupportsMono: (String) -> Bool, liveOutputs: Bool = false) throws -> MixPlan {
    let errs = validateSessionMix(mix, session)
    guard errs.isEmpty else { throw MixPlanError.invalidMix(errs) }

    var b = Builder()
    let mutes = effectiveTrackMutes(mix.tracks)
    let stripById = Dictionary(uniqueKeysWithValues: mix.tracks.enumerated().map { ($0.element.trackId, $0.offset) })
    var sources: [PlanSource] = []
    var sendTaps: [SendTap] = []

    let sumId: (String) -> String = { $0 == mainBusId ? "main:sum" : "bus:\($0):sum" }

    // Tracks, in session order.
    for (ti, track) in session.tracks.enumerated() {
        let si = stripById[track.id]!
        let s = mix.tracks[si]
        let muted = mutes[si]
        let prefix = "track:\(track.id)"
        let src = "\(prefix):src"
        b.add(src, .source(trackIndex: ti))
        sources.append(PlanSource(trackId: track.id, file: track.file, channels: track.channels, nodeId: src))

        var tap = src
        var ch = track.channels
        if ch == 1, s.inserts.contains(where: { !insertSupportsMono($0.componentId) }) {
            let up = "\(prefix):upmix"
            b.add(up, .matrix(MatrixSpec(inputs: [1], outputChannels: 2, gains: [[[1], [1]]])))
            b.connect(src, up, channels: 1)
            tap = up
            ch = 2
        }
        tap = b.chain(prefix, s.inserts, from: tap, channels: ch, owner: "Track \"\(track.id)\"")

        let fader = "\(prefix):fader"
        let gain = muted ? 0 : Float(dbToGain(s.gainDb))
        b.add(fader, .matrix(MatrixSpec(inputs: [ch], outputChannels: 2, gains: [faderPan(ch, gain: gain, pan: s.pan)])))
        b.connect(tap, fader, channels: ch)

        b.feed(fader, into: sumId(s.destination), channels: 2, gains: identity2)
        for send in s.sends {
            let level = Float(dbToGain(send.levelDb))
            let into = sumId(send.busId)
            let bus: Int
            switch send.timing {
            case .pre: bus = b.feed(tap, into: into, channels: ch, gains: spread(ch, muted ? 0 : level))
            case .post: bus = b.feed(fader, into: into, channels: 2, gains: scaled(identity2, level))
            }
            sendTaps.append(SendTap(trackId: track.id, busId: send.busId, node: into, bus: bus))
        }
    }

    // Buses, in mix order. Their outputs go to main and/or the print pack.
    var outputs = [PlanOutput(id: mainBusId, name: "Main", fileName: "main.wav", channelOffset: 0)]
    var usedNames: Set<String> = ["main.wav"]
    var printFeeds: [String] = []
    var deviceOnly: [(bus: MixBus, fader: String)] = []
    var printedDevice: [(bus: MixBus, outputIndex: Int)] = []
    for bus in mix.buses { // ids are unique (validated)
        let prefix = "bus:\(bus.id)"
        let sum = "\(prefix):sum"
        b.addSum(sum, outputChannels: 2)
        let last = b.chain(prefix, bus.inserts, from: sum, channels: 2, owner: "Bus \"\(bus.id)\"")
        let fader = "\(prefix):fader"
        b.add(fader, .matrix(MatrixSpec(inputs: [2], outputChannels: 2,
                                        gains: [bus.mute ? silent2 : scaled(identity2, Float(dbToGain(bus.gainDb)))])))
        b.connect(last, fader, channels: 2)
        if bus.output == .main { b.feed(fader, into: "main:sum", channels: 2, gains: identity2) }
        if bus.print {
            var name = printFileName(busId: bus.id)
            var n = 2
            while usedNames.contains(name) { name = printFileName(busId: "\(bus.id)-\(n)"); n += 1 }
            usedNames.insert(name)
            outputs.append(PlanOutput(id: bus.id, name: bus.name, fileName: name, channelOffset: outputs.count * 2))
            printFeeds.append(fader)
            if case .device = bus.output { printedDevice.append((bus, outputs.count - 1)) }
        } else if liveOutputs, case .device = bus.output {
            deviceOnly.append((bus, fader))
        }
    }

    // Main.
    b.addSum("main:sum", outputChannels: 2)
    let mainLast = b.chain("main", mix.main.inserts, from: "main:sum", channels: 2, owner: "Main")
    b.add("main:fader", .matrix(MatrixSpec(inputs: [2], outputChannels: 2,
                                           gains: [mix.main.mute ? silent2 : scaled(identity2, Float(dbToGain(mix.main.gainDb)))])))
    b.connect(mainLast, "main:fader", channels: 2)

    // Output pack: Main on 0–1, each printed bus on the next pair, then (live
    // only) the device-only buses.
    let width = (outputs.count + (liveOutputs ? deviceOnly.count : 0)) * 2
    let place: (Int) -> [[Float]] = { offset in
        (0..<width).map { o in [o == offset ? 1 : 0, o == offset + 1 ? 1 : 0] }
    }
    b.feed("main:fader", into: "out", channels: 2, gains: place(0))
    for (i, f) in printFeeds.enumerated() { b.feed(f, into: "out", channels: 2, gains: place((i + 1) * 2)) }
    var feeds: [DeviceFeed] = []
    if liveOutputs {
        feeds.append(DeviceFeed(id: mainBusId, packOffset: 0, deviceChannels: mix.main.output))
        for (bus, index) in printedDevice {
            if case .device(let ch) = bus.output { feeds.append(DeviceFeed(id: bus.id, packOffset: index * 2, deviceChannels: ch)) }
        }
        for (i, entry) in deviceOnly.enumerated() {
            let offset = (outputs.count + i) * 2
            b.feed(entry.fader, into: "out", channels: 2, gains: place(offset))
            if case .device(let ch) = entry.bus.output { feeds.append(DeviceFeed(id: entry.bus.id, packOffset: offset, deviceChannels: ch)) }
        }
    }
    b.addSum("out", outputChannels: width)

    var plan = MixPlan(sampleRate: session.sampleRate, nodes: b.nodes, connections: b.connections, sources: sources,
                       outputs: outputs, outputChannelCount: width, outputNodeId: "out", sendTaps: sendTaps)
    plan.deviceFeeds = feeds
    return plan
}
