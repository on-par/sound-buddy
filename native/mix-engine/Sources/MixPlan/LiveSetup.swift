// SPDX-License-Identifier: MIT
// The pure half of `sb-mix-engine live` (live record + processed print,
// ADR-0174): which device inputs become which tracks, the dry-stem layout
// stream.py writes (so every existing tool opens a live take), device output
// routing, live gain hot-swap, stdin control lines, meters and latency.
// No AVFoundation, so all of it runs under `swift test` anywhere.
import Foundation

// MARK: - Tracks (stream.py's channel grammar)

/// One recorded track: 1 (mono) or 2 (stereo) 0-based device input channels.
public struct LiveTrackSpec: Equatable {
    public var channels: [Int]
    public var label: String
    public init(channels: [Int], label: String) { self.channels = channels; self.label = label }
}

public struct LiveSetupError: Error, CustomStringConvertible, LocalizedError {
    public let description: String
    public var errorDescription: String? { description }
}

/// Parses "0,2-3,5" (stream.py's grammar: N mono, N-M stereo) plus labels
/// aligned by index ("" = unlabeled). Every channel must exist and may be
/// used once.
public func parseLiveTracks(_ tokens: String, labels: [String], inputChannels: Int) throws -> [LiveTrackSpec] {
    var tracks: [LiveTrackSpec] = []
    var used: Set<Int> = []
    let parts = tokens.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    guard !parts.isEmpty else {
        throw LiveSetupError(description: "No tracks to record — add a track on the Record tab, then press Record.")
    }
    for (i, token) in parts.enumerated() {
        let pieces = token.split(separator: "-", omittingEmptySubsequences: false).map { Int($0) }
        guard (1...2).contains(pieces.count), pieces.allSatisfy({ $0 != nil && $0! >= 0 }) else {
            throw LiveSetupError(description: "Track \"\(token)\" is not a channel (use N or N-M, 0-based) — remove the track and add it again.")
        }
        let channels = pieces.map { $0! }
        for c in channels {
            guard c < inputChannels else {
                throw LiveSetupError(description: "Track \(stripName(channels)) needs input \(c + 1), but the device has \(inputChannels) input channels — reconnect the interface or remove the track.")
            }
            guard used.insert(c).inserted else {
                throw LiveSetupError(description: "Input \(c + 1) is used twice — remove one of the tracks that records it.")
            }
        }
        let label = i < labels.count ? labels[i].trimmingCharacters(in: .whitespaces) : ""
        tracks.append(LiveTrackSpec(channels: channels, label: label))
    }
    return tracks
}

/// stream.py's strip identity: "CH01" or "CH02+CH03".
public func stripName(_ channels: [Int]) -> String {
    channels.map { String(format: "CH%02d", $0 + 1) }.joined(separator: "+")
}

let maxSlugLength = 64

/// stream.py's slugify: runs of non-alphanumerics become "-", lowercased,
/// capped at 64 characters; empty becomes "strip".
public func slugify(_ label: String) -> String {
    var out = ""
    for ch in label.unicodeScalars {
        if ch.isASCII && CharacterSet.alphanumerics.contains(ch) {
            out.append(Character(ch).lowercased())
        } else if !out.hasSuffix("-") {
            out.append("-")
        }
    }
    var slug = String(out.trimmingCharacters(in: CharacterSet(charactersIn: "-")).prefix(maxSlugLength))
    while slug.hasSuffix("-") { slug.removeLast() }
    return slug.isEmpty ? "strip" : slug
}

private func hasAlphanumeric(_ s: String) -> Bool {
    s.unicodeScalars.contains { $0.isASCII && CharacterSet.alphanumerics.contains($0) }
}

/// "NN-<slug>.wav" per track, suffixed -2, -3… past names in `taken` or
/// already chosen. A label with no letters or digits falls back to the strip
/// name, exactly as stream.py does.
public func stemFileNames(_ tracks: [LiveTrackSpec], taken: Set<String>) -> [String] {
    var used = taken
    return tracks.enumerated().map { i, t in
        let base = hasAlphanumeric(t.label) ? t.label : stripName(t.channels)
        let stem = String(format: "%02d-", i + 1) + slugify(base)
        var name = "\(stem).wav"
        var n = 2
        while used.contains(name) { name = "\(stem)-\(n).wav"; n += 1 }
        used.insert(name)
        return name
    }
}

/// The session a live take writes: stream.py's ids ("t1"…), labels, kinds and
/// stem names, plus the device channels each track reads.
public struct LiveSession: Equatable {
    public var manifest: SessionManifest
    public var sourceChannels: [[Int]]
}

public func liveSession(tracks: [LiveTrackSpec], sampleRate: Int, taken: Set<String>) -> LiveSession {
    let files = stemFileNames(tracks, taken: taken)
    let list = tracks.enumerated().map { i, t in
        SessionTrack(id: "t\(i + 1)", label: t.label.isEmpty ? stripName(t.channels) : t.label,
                     kind: t.channels.count == 1 ? .mono : .stereo, file: files[i])
    }
    return LiveSession(manifest: SessionManifest(sampleRate: sampleRate, tracks: list), sourceChannels: tracks.map(\.channels))
}

/// session.json in stream.py's shape: { name, createdAt, sampleRate,
/// tracks[{ id, label, kind, sourceChannels, file, frames }] }.
public func sessionJSON(name: String, createdAt: String, live: LiveSession, frames: Int) -> Data {
    let tracks: [[String: Any]] = live.manifest.tracks.enumerated().map { i, t in
        ["id": t.id, "label": t.label, "kind": t.kind.rawValue, "sourceChannels": live.sourceChannels[i], "file": t.file, "frames": frames]
    }
    let obj: [String: Any] = ["name": name, "createdAt": createdAt, "sampleRate": live.manifest.sampleRate, "tracks": tracks]
    return try! JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
}

/// Mirror of defaultSessionMix in mix-model.ts: every track to Main at unity,
/// Main on outputs 1–2.
public func defaultSessionMix(_ session: SessionManifest) -> SessionMix {
    SessionMix(version: mixModelVersion,
               tracks: session.tracks.map {
                   MixTrackStrip(trackId: $0.id, gainDb: 0, pan: 0, mute: false, solo: false, destination: mainBusId,
                                 sends: [], inserts: [], directOut: nil)
               },
               buses: [], main: MixMain(gainDb: 0, mute: false, output: [0, 1], inserts: []))
}

// MARK: - Device outputs

/// One pack channel added into one device output channel.
public struct OutputRoute: Equatable {
    public var packChannel: Int
    public var deviceChannel: Int
    public var gain: Float
    public init(packChannel: Int, deviceChannel: Int, gain: Float) {
        self.packChannel = packChannel; self.deviceChannel = deviceChannel; self.gain = gain
    }
}

/// A mono device output carries (L + R) / 2 of its stereo pack pair.
let monoFoldGain: Float = 0.5

private func outputRange(_ ch: [Int]) -> String {
    ch.count == 1 ? "output \(ch[0] + 1)" : "output \(ch[0] + 1)–\(ch[ch.count - 1] + 1)"
}

/// Device feeds as per-channel routes. A feed that names a channel the device
/// lacks is skipped with an actionable warning, never sent elsewhere.
public func deviceOutputRoutes(_ plan: MixPlan, outputChannels: Int) -> (routes: [OutputRoute], warnings: [String]) {
    var routes: [OutputRoute] = []
    var warnings: [String] = []
    for feed in plan.deviceFeeds {
        guard feed.deviceChannels.allSatisfy({ $0 < outputChannels }) else {
            let who = feed.id == mainBusId ? "Main" : "Bus \"\(feed.id)\""
            warnings.append("\(who) is routed to \(outputRange(feed.deviceChannels)), but the device has \(outputChannels) outputs — pick outputs the interface has.")
            continue
        }
        if feed.deviceChannels.count == 1 {
            routes.append(OutputRoute(packChannel: feed.packOffset, deviceChannel: feed.deviceChannels[0], gain: monoFoldGain))
            routes.append(OutputRoute(packChannel: feed.packOffset + 1, deviceChannel: feed.deviceChannels[0], gain: monoFoldGain))
        } else {
            for (i, d) in feed.deviceChannels.enumerated() {
                routes.append(OutputRoute(packChannel: feed.packOffset + i, deviceChannel: d, gain: 1))
            }
        }
    }
    return (routes, warnings)
}

// MARK: - Live hot-swap

private func zeroed(_ k: PlanNodeKind) -> PlanNodeKind {
    guard case .matrix(let m) = k else { return k }
    return .matrix(MatrixSpec(inputs: m.inputs, outputChannels: m.outputChannels, gains: []))
}

/// The matrix gains that differ when only levels changed (fader, pan, mute,
/// solo, send level, bus/main gain and mute): node id -> new gains. Nil when
/// the graph itself changed (routing, buses, inserts), which needs a rebuild.
public func liveGainUpdates(from old: MixPlan, to new: MixPlan) -> [String: [[[Float]]]]? {
    guard old.connections == new.connections, old.outputChannelCount == new.outputChannelCount,
          old.nodes.count == new.nodes.count else { return nil }
    var updates: [String: [[[Float]]]] = [:]
    for (a, b) in zip(old.nodes, new.nodes) {
        guard a.id == b.id, zeroed(a.kind) == zeroed(b.kind) else { return nil }
        if case .matrix(let ma) = a.kind, case .matrix(let mb) = b.kind, ma.gains != mb.gains {
            updates[b.id] = mb.gains
        }
    }
    return updates
}

/// Files are opened when the take starts, so the printed outputs are fixed
/// for the take. Returns the refusal message when `new` changes them.
public func printLayoutChange(from old: MixPlan, to new: MixPlan) -> String? {
    let key = { (p: MixPlan) in p.outputs.map { "\($0.id)@\($0.channelOffset)" } }
    guard key(old) != key(new) else { return nil }
    let names = { (p: MixPlan) in p.outputs.map(\.name).joined(separator: ", ") }
    return "The printed buses cannot change while recording (was \(names(old)); now \(names(new))) — stop the take to change what is printed."
}

/// Longest insert latency along any path to the output (seconds): what the
/// print and the device outputs lag the dry stems by. Plugin delay is not
/// compensated (ADR-0171), so this is reported, not corrected.
public func worstPathLatency(_ plan: MixPlan, nodeLatency: [String: Double]) -> Double {
    var arrive: [String: Double] = [:]
    var worst = 0.0
    for node in plan.nodes { // topological order
        let here = (arrive[node.id] ?? 0) + (nodeLatency[node.id] ?? 0)
        worst = max(worst, here)
        for c in plan.connections where c.from == node.id {
            arrive[c.to] = max(arrive[c.to] ?? 0, here)
        }
    }
    return worst
}

// MARK: - stdin control

public enum ControlCommand: Equatable {
    case setMix(SessionMix)
    case stop
}

/// One stdin line: {"cmd":"set-mix","mix":{…}} or {"cmd":"stop"}.
public func parseControlLine(_ line: String) throws -> ControlCommand {
    guard let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any], let cmd = obj["cmd"] as? String else {
        throw LiveSetupError(description: "Ignored a control line that is not {\"cmd\":…} JSON — send set-mix or stop.")
    }
    switch cmd {
    case "stop":
        return .stop
    case "set-mix":
        guard let raw = obj["mix"], JSONSerialization.isValidJSONObject(raw) else {
            throw LiveSetupError(description: "set-mix needs a \"mix\" object — send the whole session mix.")
        }
        let data = try JSONSerialization.data(withJSONObject: raw)
        do {
            return .setMix(try JSONDecoder().decode(SessionMix.self, from: data))
        } catch {
            throw LiveSetupError(description: "set-mix sent a mix that is not a valid session mix — re-save the mix and send it again.")
        }
    default:
        throw LiveSetupError(description: "Unknown control command \"\(cmd)\" — send set-mix or stop.")
    }
}

// MARK: - Meters and latency

public let meterFloorDb: Double = -120
public let defaultMeterInterval: Double = 0.1
public let minMeterInterval: Double = 0.05

public func levelDb(_ amplitude: Float) -> Double {
    guard amplitude > 0 else { return meterFloorDb }
    return max(meterFloorDb, 20 * log10(Double(amplitude)))
}

/// Peak and RMS over one meter tick.
public struct LevelAccumulator {
    public private(set) var peak: Float = 0
    private var sumSquares: Double = 0
    private var count = 0
    public init() {}
    public var rms: Float { count == 0 ? 0 : Float((sumSquares / Double(count)).squareRoot()) }
    public mutating func add(_ samples: UnsafeBufferPointer<Float>) {
        for s in samples { add(sample: s) }
    }
    public mutating func add(sample s: Float) {
        peak = max(peak, abs(s))
        sumSquares += Double(s * s)
        count += 1
    }
    public mutating func add(_ samples: [Float]) { samples.withUnsafeBufferPointer { add($0) } }
    public mutating func reset() { peak = 0; sumSquares = 0; count = 0 }
}

public struct LatencyReport: Equatable {
    public var inputMs: Double
    public var outputMs: Double?
    public var pluginMs: Double
    /// Input + plugins + output: analog in to analog out. Nil when nothing plays out.
    public var roundTripMs: Double?
}

/// `inputDeviceFrames` / `outputDeviceFrames` are the device's latency plus
/// safety offset; each side also holds one I/O buffer.
public func latencyReport(sampleRate: Int, bufferFrames: Int, inputDeviceFrames: Int, outputDeviceFrames: Int?,
                          pluginSeconds: Double) -> LatencyReport {
    let ms = { (frames: Int) in 1000 * Double(frames) / Double(sampleRate) }
    let input = ms(bufferFrames + inputDeviceFrames)
    let output = outputDeviceFrames.map { ms(bufferFrames + $0) }
    let plugin = pluginSeconds * 1000
    return LatencyReport(inputMs: input, outputMs: output, pluginMs: plugin, roundTripMs: output.map { input + $0 + plugin })
}
