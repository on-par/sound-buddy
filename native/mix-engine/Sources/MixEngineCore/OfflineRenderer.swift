// SPDX-License-Identifier: MIT
// Offline (faster than real time) render of a whole session mix through
// AVAudioEngine manual rendering. One pass renders Main plus every printed
// bus side by side (the plan's output pack); each pair of channels is split
// into its own 24-bit WAV. Files are written under temporary names and only
// renamed into place when the render finishes, so a cancel or crash never
// leaves a truncated main.wav that looks complete.
import AVFoundation
import MixPlan

public let renderChunkFrames: AVAudioFrameCount = 4096
let wavBitDepth = 24
let progressStep = 0.01

public struct RenderInputs {
    public var sessionDir: URL
    public var mixURL: URL
    public var outDir: URL
    public var tailSeconds: Double
    public var inProcess: Bool
    public init(sessionDir: URL, mixURL: URL, outDir: URL, tailSeconds: Double, inProcess: Bool) {
        self.sessionDir = sessionDir; self.mixURL = mixURL; self.outDir = outDir
        self.tailSeconds = tailSeconds; self.inProcess = inProcess
    }
}

public enum RenderOutcome: Equatable {
    case done([RenderedFile])
    case cancelled
}

/// Reads session.json + mix.json and builds the plan, with actionable errors.
public func loadPlan(sessionDir: URL, mixURL: URL) throws -> MixPlan {
    let manifestURL = sessionDir.appendingPathComponent("session.json")
    guard let manifestData = try? Data(contentsOf: manifestURL) else {
        throw EngineError(code: "session-unreadable",
                          message: "No session.json in \(sessionDir.path) — pick a captured session folder.")
    }
    let session: SessionManifest
    do { session = try SessionManifest.decode(manifestData) } catch {
        throw EngineError(code: "session-unreadable", message: error.localizedDescription)
    }
    guard let mixData = try? Data(contentsOf: mixURL) else {
        throw EngineError(code: "mix-unreadable", message: "Could not read \(mixURL.path) — save the mix from the Session tab first.")
    }
    let mix: SessionMix
    do { mix = try JSONDecoder().decode(SessionMix.self, from: mixData) } catch {
        throw EngineError(code: "mix-unreadable",
                          message: "mix.json is not a valid session mix (\(describeDecodingError(error))) — re-save the mix from the Session tab.")
    }
    do {
        return try buildMixPlan(mix: mix, session: session, insertSupportsMono: insertSupportsMono)
    } catch let MixPlanError.invalidMix(errs) {
        throw EngineError(code: "invalid-mix", message: errs.joined(separator: " "))
    }
}

private func describeDecodingError(_ error: Error) -> String {
    guard let e = error as? DecodingError else { return error.localizedDescription }
    switch e {
    case .keyNotFound(let key, let ctx): return "missing \"\(key.stringValue)\" at \(path(ctx))"
    case .typeMismatch(_, let ctx), .valueNotFound(_, let ctx), .dataCorrupted(let ctx):
        return "\(ctx.debugDescription) at \(path(ctx))"
    @unknown default: return error.localizedDescription
    }
}

private func path(_ ctx: DecodingError.Context) -> String {
    ctx.codingPath.isEmpty ? "the top level" : ctx.codingPath.map { $0.intValue.map(String.init) ?? $0.stringValue }.joined(separator: ".")
}

public func renderMix(_ inputs: RenderInputs, emit: (EngineEvent) -> Void, shouldCancel: () -> Bool) throws -> RenderOutcome {
    let plan = try loadPlan(sessionDir: inputs.sessionDir, mixURL: inputs.mixURL)
    return try renderPlan(plan, inputs, emit: emit, shouldCancel: shouldCancel)
}

public func renderPlan(_ plan: MixPlan, _ inputs: RenderInputs, emit: (EngineEvent) -> Void,
                       shouldCancel: () -> Bool) throws -> RenderOutcome {
    let rate = Double(plan.sampleRate)
    let engine = AVAudioEngine()
    let outFormat = try matrixFormat(sampleRate: rate, channels: plan.outputChannelCount)
    do {
        try engine.enableManualRenderingMode(.offline, format: outFormat, maximumFrameCount: renderChunkFrames)
    } catch {
        throw EngineError(code: "engine", message: "Offline rendering is unavailable (\(error.localizedDescription)) — update macOS and try again.")
    }
    let graph = try MixGraph(plan: plan, engine: engine, options: GraphOptions(sessionDir: inputs.sessionDir, inProcess: inputs.inProcess))
    try tryObjC { engine.connect(graph.outputNode, to: engine.outputNode, format: outFormat) }

    let totalFrames = graph.lengthFrames + AVAudioFramePosition((inputs.tailSeconds * rate).rounded())
    let duration = Double(totalFrames) / rate

    do {
        try FileManager.default.createDirectory(at: inputs.outDir, withIntermediateDirectories: true)
    } catch {
        throw EngineError(code: "output", message: "Could not create \(inputs.outDir.path) (\(error.localizedDescription)) — pick a folder you can write to.")
    }
    let finals = plan.outputs.map { inputs.outDir.appendingPathComponent($0.fileName) }
    let partials = plan.outputs.map { inputs.outDir.appendingPathComponent(".partial-\($0.fileName)") }
    let removePartials = { partials.forEach { try? FileManager.default.removeItem(at: $0) } }

    var writers: [AVAudioFile] = []
    let stereo = try matrixFormat(sampleRate: rate, channels: 2)
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 2,
        AVLinearPCMBitDepthKey: wavBitDepth, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false,
    ]
    do {
        for url in partials {
            writers.append(try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false))
        }
    } catch {
        removePartials()
        throw EngineError(code: "output", message: "Could not write WAVs to \(inputs.outDir.path) (\(error.localizedDescription)) — check free space and folder permissions.")
    }

    emit(.start(durationSeconds: duration, sampleRate: plan.sampleRate, outputs: plan.outputs.map(\.id)))
    do {
        try engine.start()
    } catch {
        writers.removeAll()
        removePartials()
        throw EngineError(code: "engine", message: "The mix engine did not start (\(error.localizedDescription)) — remove plugins one at a time to find the one that fails.")
    }
    graph.startPlayers()

    let buffer = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: engine.manualRenderingMaximumFrameCount)!
    let split = AVAudioPCMBuffer(pcmFormat: stereo, frameCapacity: engine.manualRenderingMaximumFrameCount)!
    var lastProgress = -1.0
    defer { engine.stop() }

    while engine.manualRenderingSampleTime < totalFrames {
        if shouldCancel() {
            writers.removeAll()
            removePartials()
            return .cancelled
        }
        let remaining = totalFrames - engine.manualRenderingSampleTime
        let frames = AVAudioFrameCount(min(AVAudioFramePosition(buffer.frameCapacity), remaining))
        let status: AVAudioEngineManualRenderingStatus
        do {
            status = try engine.renderOffline(frames, to: buffer)
        } catch {
            writers.removeAll()
            removePartials()
            throw EngineError(code: "engine", message: "Rendering stopped at \(String(format: "%.1f", Double(engine.manualRenderingSampleTime) / rate)) s (\(error.localizedDescription)) — a plugin may have failed; remove inserts one at a time to find it.")
        }
        switch status {
        case .success:
            for (i, out) in plan.outputs.enumerated() {
                split.frameLength = buffer.frameLength
                for c in 0..<2 {
                    split.floatChannelData![c].update(from: buffer.floatChannelData![out.channelOffset + c], count: Int(buffer.frameLength))
                }
                do { try writers[i].write(from: split) } catch {
                    writers.removeAll()
                    removePartials()
                    throw EngineError(code: "output", message: "Writing \(out.fileName) failed (\(error.localizedDescription)) — check free space.")
                }
            }
            let fraction = Double(engine.manualRenderingSampleTime) / Double(max(1, totalFrames))
            if fraction - lastProgress >= progressStep || fraction >= 1 {
                lastProgress = fraction
                emit(.progress(fraction: fraction, renderedSeconds: Double(engine.manualRenderingSampleTime) / rate))
            }
        case .insufficientDataFromInputNode, .cannotDoInCurrentContext:
            continue
        case .error:
            fallthrough
        @unknown default:
            writers.removeAll()
            removePartials()
            throw EngineError(code: "engine", message: "Rendering failed at \(String(format: "%.1f", Double(engine.manualRenderingSampleTime) / rate)) s — remove inserts one at a time to find the plugin that fails.")
        }
    }

    writers.removeAll() // closes the files (header finalised on release)
    var rendered: [RenderedFile] = []
    for (i, out) in plan.outputs.enumerated() {
        try? FileManager.default.removeItem(at: finals[i])
        do { try FileManager.default.moveItem(at: partials[i], to: finals[i]) } catch {
            removePartials()
            throw EngineError(code: "output", message: "Could not save \(out.fileName) (\(error.localizedDescription)) — close any app using it and render again.")
        }
        rendered.append(RenderedFile(id: out.id, path: finals[i].path))
    }
    return .done(rendered)
}
