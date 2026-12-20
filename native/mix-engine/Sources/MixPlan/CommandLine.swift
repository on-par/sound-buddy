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

public enum Command: Equatable {
    case listPlugins
    case render(RenderRequest)
}

public struct UsageError: Error, CustomStringConvertible, LocalizedError {
    public let description: String
    public var errorDescription: String? { description }
}

public let usageText = """
usage: sb-mix-engine list-plugins
       sb-mix-engine render --session <dir> --mix <mix.json> --out <dir> [--tail <seconds>] [--in-process]
"""

public func parseCommandLine(_ args: [String]) throws -> Command {
    guard let verb = args.first else {
        throw UsageError(description: "Missing command — run list-plugins or render.\n\(usageText)")
    }
    switch verb {
    case "list-plugins":
        return .listPlugins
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
        throw UsageError(description: "Unknown command \"\(verb)\" — run list-plugins or render.\n\(usageText)")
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
    }
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])
    return String(decoding: data, as: UTF8.self)
}
