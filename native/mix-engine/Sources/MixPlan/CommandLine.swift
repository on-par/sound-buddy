// SPDX-License-Identifier: MIT
// sb-mix-engine argv parsing and its NDJSON event vocabulary — pure, so the
// Electron side's parser (app/electron/mix-engine.ts) is tested against the
// same shapes.
import Foundation

public struct RenderRequest: Equatable {
    public var sessionDir: String
    public var mixPath: String
    public var outDir: String
    public var tailSeconds: Double
    public var inProcess: Bool
    public init(sessionDir: String, mixPath: String, outDir: String, tailSeconds: Double, inProcess: Bool) {
        self.sessionDir = sessionDir; self.mixPath = mixPath; self.outDir = outDir
        self.tailSeconds = tailSeconds; self.inProcess = inProcess
    }
}

/// `live`: record dry stems from a device (or, for tests, a WAV) while
/// running the mix in real time and printing it (ADR-0174).
public struct LiveRequest: Equatable {
    public var sessionDir: String
    public var channels: String
    public var labels: [String] = []
    /// Nil = the default mix (every track to Main).
    public var mixPath: String?
    /// CoreAudio device UID or name; nil = the system default input.
    public var device: String?
    /// Read input from this WAV instead of a device (CI / no-hardware runs).
    public var inputFile: String?
    /// Pace file input at real time (so stdin and SIGTERM can be exercised).
    public var pace = false
    /// Send Main and device-routed buses to the device's outputs.
    public var playOut = false
    /// Ask the device for this I/O buffer size; nil leaves it as it is.
    public var bufferFrames: Int?
    public var meterInterval: Double = defaultMeterInterval
    public var inProcess = false
    /// Where main.wav and bus-*.wav go; nil = <session>/print.
    public var printDir: String?
    /// File input only: write what the device outputs would carry to this WAV
    /// (`outputChannels` wide), so output routing is testable without hardware.
    public var outputFile: String?
    public var outputChannels: Int?
    public init(sessionDir: String, channels: String) { self.sessionDir = sessionDir; self.channels = channels }
}

/// Widest output capture a file-backed run writes (a 64-out interface).
public let maxCaptureOutputChannels = 64

/// Largest I/O buffer the real-time graph is prepared for.
public let maxLiveBufferFrames = 4096

public enum Command: Equatable {
    case listPlugins
    case render(RenderRequest)
    case live(LiveRequest)
}

public struct UsageError: Error, CustomStringConvertible, LocalizedError {
    public let description: String
    public var errorDescription: String? { description }
}

public let usageText = """
usage: sb-mix-engine list-plugins
       sb-mix-engine render --session <dir> --mix <mix.json> --out <dir> [--tail <seconds>] [--in-process]
       sb-mix-engine live --session <dir> --channels <N,N-M,…> [--labels <json>] [--mix <mix.json>]
                          [--device <uid|name>] [--play-out] [--buffer <frames>] [--meter-interval <s>]
                          [--print-dir <dir>] [--in-process]
                          [--input-file <wav> [--pace] [--output-file <wav> --output-channels <n>]]
"""

private func parseLive(_ args: ArraySlice<String>) throws -> LiveRequest {
    var values: [String: String] = [:]
    var flags: Set<String> = []
    var i = args.startIndex
    while i < args.endIndex {
        let flag = args[i]
        switch flag {
        case "--play-out", "--pace", "--in-process":
            flags.insert(flag)
            i += 1
        case "--session", "--channels", "--labels", "--mix", "--device", "--buffer", "--meter-interval", "--input-file",
             "--print-dir", "--output-file", "--output-channels":
            guard i + 1 < args.endIndex else { throw UsageError(description: "\(flag) needs a value.\n\(usageText)") }
            values[flag] = args[i + 1]
            i += 2
        default:
            throw UsageError(description: "Unknown option \(flag) for live.\n\(usageText)")
        }
    }
    for required in ["--session", "--channels"] where values[required] == nil {
        throw UsageError(description: "live needs \(required).\n\(usageText)")
    }
    var r = LiveRequest(sessionDir: values["--session"]!, channels: values["--channels"]!)
    r.mixPath = values["--mix"]
    r.device = values["--device"]
    r.inputFile = values["--input-file"]
    r.playOut = flags.contains("--play-out")
    r.pace = flags.contains("--pace")
    r.inProcess = flags.contains("--in-process")
    r.printDir = values["--print-dir"]
    r.outputFile = values["--output-file"]
    if r.outputFile != nil {
        guard r.inputFile != nil else {
            throw UsageError(description: "--output-file captures the outputs of a file-backed run — add --input-file.")
        }
        guard let raw = values["--output-channels"], let n = Int(raw), (1...maxCaptureOutputChannels).contains(n) else {
            throw UsageError(description: "--output-file needs --output-channels 1–\(maxCaptureOutputChannels).")
        }
        r.outputChannels = n
    }
    if let raw = values["--labels"] {
        guard let list = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [Any] else {
            throw UsageError(description: "--labels must be a JSON array of strings, e.g. [\"Kick\",\"\"].")
        }
        r.labels = list.map { ($0 as? String) ?? "" }
    }
    if let b = values["--buffer"] {
        guard let v = Int(b), (1...maxLiveBufferFrames).contains(v) else {
            throw UsageError(description: "--buffer must be 1–\(maxLiveBufferFrames) frames (got \"\(b)\").")
        }
        r.bufferFrames = v
    }
    if let m = values["--meter-interval"] {
        guard let v = Double(m), v.isFinite, v >= minMeterInterval else {
            throw UsageError(description: "--meter-interval must be at least \(minMeterInterval) seconds (got \"\(m)\").")
        }
        r.meterInterval = v
    }
    return r
}

public func parseCommandLine(_ args: [String]) throws -> Command {
    guard let verb = args.first else {
        throw UsageError(description: "Missing command — run list-plugins, render or live.\n\(usageText)")
    }
    switch verb {
    case "list-plugins":
        return .listPlugins
    case "live":
        return .live(try parseLive(args.dropFirst()))
    case "render":
        var values: [String: String] = [:]
        var inProcess = false
        var i = 1
        while i < args.count {
            let flag = args[i]
            switch flag {
            case "--in-process":
                inProcess = true
                i += 1
            case "--session", "--mix", "--out", "--tail":
                guard i + 1 < args.count else { throw UsageError(description: "\(flag) needs a value.\n\(usageText)") }
                values[flag] = args[i + 1]
                i += 2
            default:
                throw UsageError(description: "Unknown option \(flag) for render.\n\(usageText)")
            }
        }
        for required in ["--session", "--mix", "--out"] where values[required] == nil {
            throw UsageError(description: "render needs \(required).\n\(usageText)")
        }
        var tail = 0.0
        if let t = values["--tail"] {
            guard let v = Double(t), v >= 0, v.isFinite else {
                throw UsageError(description: "--tail must be a number of seconds, 0 or more (got \"\(t)\").")
            }
            tail = v
        }
        return .render(RenderRequest(sessionDir: values["--session"]!, mixPath: values["--mix"]!,
                                     outDir: values["--out"]!, tailSeconds: tail, inProcess: inProcess))
    default:
        throw UsageError(description: "Unknown command \"\(verb)\" — run list-plugins, render or live.\n\(usageText)")
    }
}

public struct PluginInfo: Equatable {
    public var componentId: String
    public var name: String
    public var manufacturer: String
    public var hasCustomView: Bool
    public init(componentId: String, name: String, manufacturer: String, hasCustomView: Bool) {
        self.componentId = componentId; self.name = name; self.manufacturer = manufacturer; self.hasCustomView = hasCustomView
    }
}

public struct RenderedFile: Equatable {
    public var id: String
    public var path: String
    public init(id: String, path: String) { self.id = id; self.path = path }
}

public enum EngineEvent: Equatable {
    case plugins([PluginInfo])
    case start(durationSeconds: Double, sampleRate: Int, outputs: [String])
    case progress(fraction: Double, renderedSeconds: Double)
    case warning(String)
    case done(outputs: [RenderedFile], seconds: Double)
    case cancelled
    case error(code: String, message: String)
    // live
    case started(LiveStarted)
    case meters(tracks: [LiveLevel], buses: [LiveLevel], load: LiveLoad)
    case xrun(LiveXruns)
    case mixApplied(rebuilt: Bool)
    case stopped(LiveStopped)
}

public struct LiveLevel: Equatable {
    public var id: String
    public var peakDb: Double
    public var rmsDb: Double
    public init(id: String, peakDb: Double, rmsDb: Double) { self.id = id; self.peakDb = peakDb; self.rmsDb = rmsDb }
}

/// Real-time thread load: time spent in the I/O callback / buffer duration.
public struct LiveLoad: Equatable {
    public var average: Double
    public var peak: Double
    public init(average: Double, peak: Double) { self.average = average; self.peak = peak }
}

/// Running totals since the take started.
public struct LiveXruns: Equatable {
    /// The device reported it could not keep up (kAudioDeviceProcessorOverload).
    public var overloads: Int
    /// The mix graph failed a render cycle (the print got silence for it).
    public var renderErrors: Int
    /// Frames the disk writer could not keep up with (written as silence so
    /// every file stays sample-aligned).
    public var droppedFrames: Int
    public init(overloads: Int, renderErrors: Int, droppedFrames: Int) {
        self.overloads = overloads; self.renderErrors = renderErrors; self.droppedFrames = droppedFrames
    }
}

public struct LiveStarted: Equatable {
    public var device: String
    public var sampleRate: Int
    public var bufferFrames: Int
    public var inputChannels: Int
    public var outputChannels: Int
    public var playOut: Bool
    public var stems: [RenderedFile]
    public var prints: [RenderedFile]
    public var latency: LatencyReport
    public init(device: String, sampleRate: Int, bufferFrames: Int, inputChannels: Int, outputChannels: Int, playOut: Bool,
                stems: [RenderedFile], prints: [RenderedFile], latency: LatencyReport) {
        self.device = device; self.sampleRate = sampleRate; self.bufferFrames = bufferFrames; self.inputChannels = inputChannels
        self.outputChannels = outputChannels; self.playOut = playOut; self.stems = stems; self.prints = prints; self.latency = latency
    }
}

public struct LiveStopped: Equatable {
    public var stems: [RenderedFile]
    public var prints: [RenderedFile]
    public var sessionJson: String
    public var frames: Int
    public var seconds: Double
    public var xruns: LiveXruns
    public var load: LiveLoad
    /// Helper process CPU time / wall time over the take, in percent of one core.
    public var cpuPercent: Double
    public init(stems: [RenderedFile], prints: [RenderedFile], sessionJson: String, frames: Int, seconds: Double,
                xruns: LiveXruns, load: LiveLoad, cpuPercent: Double) {
        self.stems = stems; self.prints = prints; self.sessionJson = sessionJson; self.frames = frames; self.seconds = seconds
        self.xruns = xruns; self.load = load; self.cpuPercent = cpuPercent
    }
}

private func files(_ list: [RenderedFile]) -> [[String: String]] { list.map { ["id": $0.id, "path": $0.path] } }
private func level(_ l: LiveLevel) -> [String: Any] { ["id": l.id, "peakDb": round4(l.peakDb), "rmsDb": round4(l.rmsDb)] }
private func load(_ l: LiveLoad) -> [String: Any] { ["average": round4(l.average), "peak": round4(l.peak)] }
private func xruns(_ x: LiveXruns) -> [String: Any] {
    ["overloads": x.overloads, "renderErrors": x.renderErrors, "droppedFrames": x.droppedFrames]
}
private func latency(_ l: LatencyReport) -> [String: Any] {
    var o: [String: Any] = ["inputMs": round4(l.inputMs), "pluginMs": round4(l.pluginMs)]
    if let v = l.outputMs { o["outputMs"] = round4(v) }
    if let v = l.roundTripMs { o["roundTripMs"] = round4(v) }
    return o
}

private func round4(_ d: Double) -> Double { (d * 10_000).rounded() / 10_000 }

/// One JSON object, no trailing newline.
public func encodeEvent(_ e: EngineEvent) -> String {
    let obj: [String: Any]
    switch e {
    case .plugins(let list):
        obj = ["type": "plugins", "plugins": list.map {
            ["componentId": $0.componentId, "name": $0.name, "manufacturer": $0.manufacturer, "hasCustomView": $0.hasCustomView]
        }]
    case .start(let d, let rate, let outs):
        obj = ["type": "start", "durationSeconds": round4(d), "sampleRate": rate, "outputs": outs]
    case .progress(let f, let s):
        obj = ["type": "progress", "fraction": round4(f), "renderedSeconds": round4(s)]
    case .warning(let m):
        obj = ["type": "warning", "message": m]
    case .done(let outs, let s):
        obj = ["type": "done", "outputs": outs.map { ["id": $0.id, "path": $0.path] }, "seconds": round4(s)]
    case .cancelled:
        obj = ["type": "cancelled"]
    case .error(let code, let m):
        obj = ["type": "error", "code": code, "message": m]
    case .started(let s):
        obj = ["type": "started", "device": s.device, "sampleRate": s.sampleRate, "bufferFrames": s.bufferFrames,
               "inputChannels": s.inputChannels, "outputChannels": s.outputChannels, "playOut": s.playOut,
               "stems": files(s.stems), "prints": files(s.prints), "latency": latency(s.latency)]
    case .meters(let tracks, let buses, let l):
        obj = ["type": "meters", "tracks": tracks.map(level), "buses": buses.map(level), "load": load(l)]
    case .xrun(let x):
        obj = xruns(x).merging(["type": "xrun"]) { a, _ in a }
    case .mixApplied(let rebuilt):
        obj = ["type": "mix-applied", "rebuilt": rebuilt]
    case .stopped(let s):
        obj = ["type": "stopped", "stems": files(s.stems), "prints": files(s.prints), "sessionJson": s.sessionJson,
               "frames": s.frames, "seconds": round4(s.seconds), "xruns": xruns(s.xruns), "load": load(s.load),
               "cpuPercent": round4(s.cpuPercent)]
    }
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])
    return String(decoding: data, as: UTF8.self)
}
