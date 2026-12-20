// SPDX-License-Identifier: MIT
// Wires a MixPlan into an AVAudioEngine. Mode-agnostic: it attaches and
// connects everything up to the plan's output node and stops there, so the
// offline renderer (today) and a real-time player (a later slice) only differ
// in where they connect `outputNode` and how they drive the engine.
import AVFoundation
import MixPlan

public struct GraphOptions {
    public var sessionDir: URL
    /// Load AUs in this process instead of out-of-process. Diagnostics only.
    public var inProcess: Bool
    /// Live record: sources read device input channels instead of stems.
    public var liveInput: LiveInput?
    public init(sessionDir: URL, inProcess: Bool, liveInput: LiveInput? = nil) {
        self.sessionDir = sessionDir; self.inProcess = inProcess; self.liveInput = liveInput
    }
}

public final class MixGraph {
    public let plan: MixPlan
    public let engine: AVAudioEngine
    public private(set) var nodes: [String: AVAudioNode] = [:]
    public private(set) var matrices: [String: MatrixAudioUnit] = [:]
    public private(set) var players: [(node: AVAudioPlayerNode, file: AVAudioFile)] = []
    public var outputNode: AVAudioNode { nodes[plan.outputNodeId]! }
    public var outputFormat: AVAudioFormat
    /// Longest stem, in frames at the session rate.
    public private(set) var lengthFrames: AVAudioFramePosition = 0

    public init(plan: MixPlan, engine: AVAudioEngine, options: GraphOptions) throws {
        self.plan = plan
        self.engine = engine
        let rate = Double(plan.sampleRate)
        outputFormat = try matrixFormat(sampleRate: rate, channels: plan.outputChannelCount)

        for node in plan.nodes {
            let av: AVAudioNode
            switch node.kind {
            case .source(let ti):
                let src = plan.sources.first { $0.nodeId == node.id }!
                if let live = options.liveInput {
                    av = try makeLiveSource(live, channels: live.sourceChannels[ti], sampleRate: rate)
                    try tryObjC { engine.attach(av) }
                    nodes[node.id] = av
                    continue
                }
                let file = try openStem(src, options.sessionDir, rate: rate)
                let player = AVAudioPlayerNode()
                players.append((player, file))
                lengthFrames = max(lengthFrames, file.length)
                av = player
            case .insert(let spec):
                av = try loadInsert(spec, inProcess: options.inProcess)
            case .matrix(let spec):
                let (unit, matrix) = try makeMatrixNode(spec, sampleRate: rate)
                matrices[node.id] = matrix
                av = unit
            }
            try tryObjC { engine.attach(av) }
            nodes[node.id] = av
        }

        // Fan-out: one output bus can feed several inputs (pre/post sends).
        var order: [String] = []
        var byFrom: [String: [PlanConnection]] = [:]
        for c in plan.connections {
            if byFrom[c.from] == nil { order.append(c.from) }
            byFrom[c.from, default: []].append(c)
        }
        for from in order {
            let conns = byFrom[from]!
            let src = nodes[from]!
            let channels = conns[0].channels
            let format = try matrixFormat(sampleRate: rate, channels: channels)
            try probeInsertFormat(from, format, conns.map { nodes[$0.to]! })
            let points = conns.map { AVAudioConnectionPoint(node: nodes[$0.to]!, bus: $0.toBus) }
            do {
                try tryObjC { engine.connect(src, to: points, fromBus: 0, format: format) }
            } catch {
                throw EngineError(code: "engine",
                                  message: "Could not connect \(from) (\(channels) ch) — \(error.localizedDescription). Remove the last insert you added and try again.")
            }
        }
    }

    /// AU inserts must accept the channel count the plan gives them; ask
    /// before connecting so a refusal is an actionable error, not a crash.
    private func probeInsertFormat(_ from: String, _ format: AVAudioFormat, _ targets: [AVAudioNode]) throws {
        let candidates = [(from, nodes[from]!)] + targets.compactMap { t in nodes.first { $0.value === t }.map { ($0.key, t) } }
        for (id, node) in candidates {
            guard case .insert(let spec)? = plan.node(id)?.kind, let unit = node as? AVAudioUnit else { continue }
            let au = unit.auAudioUnit
            do {
                if id == from { try au.outputBusses[0].setFormat(format) } else { try au.inputBusses[0].setFormat(format) }
            } catch {
                let shape = format.channelCount == 1 ? "mono" : "stereo"
                throw EngineError(code: "plugin-format",
                                  message: "\(spec.owner) insert \"\(spec.name)\" cannot run on a \(shape) \(Int(format.sampleRate)) Hz signal — move it to a stereo bus or pick another plugin.")
            }
        }
    }

    /// Insert nodes by plan id, for latency reporting.
    public var inserts: [(id: String, unit: AVAudioUnit)] {
        plan.nodes.compactMap { n in
            guard case .insert = n.kind, let u = nodes[n.id] as? AVAudioUnit else { return nil }
            return (n.id, u)
        }
    }

    /// Schedule every stem from time zero. Call after `engine.start()`.
    public func startPlayers() {
        for (player, file) in players {
            player.scheduleFile(file, at: nil, completionHandler: nil)
            player.play()
        }
    }
}

private func openStem(_ src: PlanSource, _ dir: URL, rate: Double) throws -> AVAudioFile {
    let url = dir.appendingPathComponent(src.file)
    guard FileManager.default.fileExists(atPath: url.path) else {
        throw EngineError(code: "stem-missing",
                          message: "Track \"\(src.trackId)\" stem \(src.file) is missing from the session folder — restore the file or re-capture the session.")
    }
    let file: AVAudioFile
    do {
        file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
    } catch {
        throw EngineError(code: "stem-format",
                          message: "Track \"\(src.trackId)\" stem \(src.file) could not be read (\(error.localizedDescription)) — re-export it as WAV.")
    }
    if file.fileFormat.sampleRate != rate {
        throw EngineError(code: "stem-format",
                          message: "Track \"\(src.trackId)\" stem \(src.file) is \(Int(file.fileFormat.sampleRate)) Hz but the session is \(Int(rate)) Hz — resample the stem to the session rate.")
    }
    if Int(file.processingFormat.channelCount) != src.channels {
        throw EngineError(code: "stem-format",
                          message: "Track \"\(src.trackId)\" stem \(src.file) has \(file.processingFormat.channelCount) channels but session.json says \(src.channels == 1 ? "mono" : "stereo") — fix the track kind in session.json.")
    }
    return file
}
