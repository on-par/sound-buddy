// SPDX-License-Identifier: MIT
// Swift mirror of packages/shared/src/mix-model.ts (ADR-0168). That TypeScript
// file is the contract; this file decodes the same mix.json and applies the
// same gain/pan/solo laws. Keep the two in step — the engine-parity test in
// the shared model's epic (#1933) compares their output.
import Foundation

public let mixModelVersion = 1
public let mixFileName = "mix.json"
public let mainBusId = "main"
public let minGainDb: Double = -144 // treated as silence
public let maxGainDb: Double = 12
let maxOutputWidth = 2

public struct MixSend: Codable, Equatable {
    public enum Timing: String, Codable { case pre, post }
    public var busId: String
    public var levelDb: Double
    public var timing: Timing
    public init(busId: String, levelDb: Double, timing: Timing) {
        self.busId = busId; self.levelDb = levelDb; self.timing = timing
    }
}

/// An Audio Unit insert. `componentId` is "type:subtype:manufacturer";
/// `state` is base64 of the plugin's ClassInfo plist (AUAudioUnit.fullState).
public struct MixInsert: Codable, Equatable {
    public var kind: String
    public var componentId: String
    public var name: String
    public var bypass: Bool
    public var state: String?
    public init(kind: String, componentId: String, name: String, bypass: Bool, state: String?) {
        self.kind = kind; self.componentId = componentId; self.name = name; self.bypass = bypass; self.state = state
    }
}

public struct MixTrackStrip: Codable, Equatable {
    public var trackId: String
    public var gainDb: Double
    public var pan: Double
    public var mute: Bool
    public var solo: Bool
    public var destination: String
    public var sends: [MixSend]
    public var inserts: [MixInsert]
    public var directOut: [Int]?
    public init(trackId: String, gainDb: Double, pan: Double, mute: Bool, solo: Bool, destination: String,
                sends: [MixSend], inserts: [MixInsert], directOut: [Int]?) {
        self.trackId = trackId; self.gainDb = gainDb; self.pan = pan; self.mute = mute; self.solo = solo
        self.destination = destination; self.sends = sends; self.inserts = inserts; self.directOut = directOut
    }
}

public struct MixBus: Codable, Equatable {
    public enum Kind: String, Codable { case group, aux }
    /// "main" or 1–2 device channels.
    public enum Output: Codable, Equatable {
        case main
        case device([Int])
        public init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if let s = try? c.decode(String.self) {
                guard s == "main" else {
                    throw DecodingError.dataCorruptedError(in: c, debugDescription: "bus output \"\(s)\" must be \"main\" or a list of device channels")
                }
                self = .main
            } else {
                self = .device(try c.decode([Int].self))
            }
        }
        public func encode(to encoder: Encoder) throws {
            var c = encoder.singleValueContainer()
            switch self {
            case .main: try c.encode("main")
            case .device(let ch): try c.encode(ch)
            }
        }
    }
    public var id: String
    public var name: String
    public var kind: Kind
    public var gainDb: Double
    public var mute: Bool
    public var output: Output
    public var inserts: [MixInsert]
    public var print: Bool
    public init(id: String, name: String, kind: Kind, gainDb: Double, mute: Bool, output: Output, inserts: [MixInsert], print: Bool) {
        self.id = id; self.name = name; self.kind = kind; self.gainDb = gainDb; self.mute = mute
        self.output = output; self.inserts = inserts; self.print = print
    }
}

public struct MixMain: Codable, Equatable {
    public var gainDb: Double
    public var mute: Bool
    public var output: [Int]
    public var inserts: [MixInsert]
    public init(gainDb: Double, mute: Bool, output: [Int], inserts: [MixInsert]) {
        self.gainDb = gainDb; self.mute = mute; self.output = output; self.inserts = inserts
    }
}

public struct SessionMix: Codable, Equatable {
    public var version: Int
    public var tracks: [MixTrackStrip]
    public var buses: [MixBus]
    public var main: MixMain
    public init(version: Int, tracks: [MixTrackStrip], buses: [MixBus], main: MixMain) {
        self.version = version; self.tracks = tracks; self.buses = buses; self.main = main
    }
}

// MARK: - Gain laws (identical to mix-model.ts)

public func dbToGain(_ db: Double) -> Double {
    db <= minGainDb ? 0 : pow(10, db / 20)
}

/// Constant-power (sin/cos) pan law: centre = -3 dB per side. Returns (L, R).
public func panGains(_ pan: Double) -> (Float, Float) {
    let p = min(1, max(-1, pan))
    let theta = (p + 1) * Double.pi / 4
    return (Float(cos(theta)), Float(sin(theta)))
}

/// Solo-in-place: with any solo engaged, every unsoloed track is muted. A
/// muted track stays muted even when soloed.
public func effectiveTrackMutes(_ strips: [MixTrackStrip]) -> [Bool] {
    let anySolo = strips.contains { $0.solo }
    return strips.map { $0.mute || (anySolo && !$0.solo) }
}

// MARK: - Audio Unit component ids

public func fourCC(_ s: String) -> UInt32 {
    s.unicodeScalars.prefix(4).reduce(0) { ($0 << 8) | (UInt32($1.value) & 0xFF) }
}

public func fourCCString(_ v: UInt32) -> String {
    let bytes = [24, 16, 8, 0].map { UInt8((v >> UInt32($0)) & 0xFF) }
    return String(decoding: bytes, as: UTF8.self)
}

public struct AUComponentId: Equatable, Hashable {
    public var type: String
    public var subtype: String
    public var manufacturer: String
    public init(type: String, subtype: String, manufacturer: String) {
        self.type = type; self.subtype = subtype; self.manufacturer = manufacturer
    }
    /// Parses "type:subtype:manufacturer" (three 4-char codes, no spaces).
    public init?(parse s: String) {
        let parts = s.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3, parts.allSatisfy({ $0.count == 4 && !$0.contains(where: \.isWhitespace) }) else { return nil }
        self.init(type: parts[0], subtype: parts[1], manufacturer: parts[2])
    }
    public var string: String { "\(type):\(subtype):\(manufacturer)" }
}

// MARK: - session.json

public struct SessionTrack: Equatable {
    public enum Kind: String { case mono, stereo }
    public var id: String
    public var label: String
    public var kind: Kind
    public var file: String
    public var channels: Int { kind == .mono ? 1 : 2 }
    public init(id: String, label: String, kind: Kind, file: String) {
        self.id = id; self.label = label; self.kind = kind; self.file = file
    }
}

public struct ManifestError: Error, CustomStringConvertible, LocalizedError {
    public let description: String
    public var errorDescription: String? { description }
}

/// The parts of session.json (written by stream.py) the engine needs.
public struct SessionManifest: Equatable {
    public var sampleRate: Int
    public var tracks: [SessionTrack]
    public init(sampleRate: Int, tracks: [SessionTrack]) {
        self.sampleRate = sampleRate; self.tracks = tracks
    }

    public static func decode(_ data: Data) throws -> SessionManifest {
        guard let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw ManifestError(description: "session.json is not a JSON object — re-capture the session or restore session.json.")
        }
        guard let rate = (raw["sampleRate"] as? NSNumber)?.intValue, rate > 0 else {
            throw ManifestError(description: "session.json is missing sampleRate — re-capture the session or restore session.json.")
        }
        guard let list = raw["tracks"] as? [[String: Any]], !list.isEmpty else {
            throw ManifestError(description: "session.json has no tracks — pick a session folder that holds recorded stems.")
        }
        var tracks: [SessionTrack] = []
        for (i, t) in list.enumerated() {
            guard let label = t["label"] as? String, let file = t["file"] as? String, let k = t["kind"] as? String else {
                throw ManifestError(description: "session.json track \(i + 1) needs label, kind and file — re-capture the session.")
            }
            guard let kind = SessionTrack.Kind(rawValue: k) else {
                throw ManifestError(description: "session.json track \(i + 1) has kind \"\(k)\" — only mono and stereo stems can be mixed.")
            }
            // stream.py writes ids "t1", "t2", …; older manifests had none.
            let id = (t["id"] as? String) ?? "t\(i + 1)"
            tracks.append(SessionTrack(id: id, label: label, kind: kind, file: file))
        }
        return SessionManifest(sampleRate: rate, tracks: tracks)
    }
}
