// SPDX-License-Identifier: MIT
// `sb-mix-engine live` (ADR-0174): record dry stems from an input device and,
// in the same I/O cycle, run the session mix through the ADR-0171 graph in
// real time, printing Main and every `print: true` bus to its own WAV and
// (with --play-out) sending Main and device-routed buses to the device's
// outputs.
//
//   I/O thread (HAL or file driver)          writer thread
//   ─────────────────────────────            ─────────────
//   input ─▶ LiveInput ─▶ graph (AVAudioEngine realtime manual rendering)
//         │                    └▶ pack ─▶ device outputs (routes)
//         └──── stems + pack, interleaved ─▶ SBRing ─▶ stem WAVs, print WAVs, meters
//
// The I/O thread never allocates, locks, logs or touches a file: it renders,
// copies, and pushes whole frames into a lock-free ring. If the writer falls
// behind, the frames it could not take are counted and later written as
// silence so every file stays sample-aligned with the others.
import AVFoundation
import AudioToolbox
import MixPlan
import SBObjCSupport

/// Seconds of audio the ring between the I/O thread and the disk writer holds.
let liveRingSeconds = 4.0
/// Frames the writer moves per pass.
let writerChunkFrames = 4096
/// Writer poll interval when the ring is empty (microseconds).
let writerIdleMicros: useconds_t = 5_000
/// How long a mix rebuild waits for the I/O thread to let go of the old graph.
let swapTimeoutMs: UInt32 = 500
let nanosPerSecond = 1e9

// MARK: - Sources

/// The device input of the current I/O cycle. Every live source node reads
/// its channels from here during the render the I/O thread drives.
public final class LiveInput {
    public let sourceChannels: [[Int]]
    var list: UnsafePointer<AudioBufferList>?
    public init(sourceChannels: [[Int]]) { self.sourceChannels = sourceChannels }
}

/// Channel indexes in memory the render block can read without Swift arrays.
final class ChannelMap {
    let count: Int
    let indexes: UnsafeMutablePointer<Int>
    init(_ channels: [Int]) {
        count = channels.count
        indexes = .allocate(capacity: max(1, channels.count))
        for (i, c) in channels.enumerated() { indexes[i] = c }
    }
    deinit { indexes.deallocate() }
}

/// A track source: copies its 1 or 2 device channels from the cycle's input.
func makeLiveSource(_ input: LiveInput, channels: [Int], sampleRate: Double) throws -> AVAudioNode {
    let format = try matrixFormat(sampleRate: sampleRate, channels: channels.count)
    let map = ChannelMap(channels)
    return AVAudioSourceNode(format: format) { _, _, frameCount, outData in
        let out = UnsafeMutableAudioBufferListPointer(outData)
        let bytes = Int(frameCount) * MemoryLayout<Float>.size
        let inList = input.list.map { UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: $0)) }
        for i in 0..<min(map.count, out.count) {
            guard let dst = out[i].mData else { continue }
            out[i].mDataByteSize = UInt32(bytes)
            let ch = map.indexes[i]
            if let list = inList, ch < list.count, let src = list[ch].mData {
                memcpy(dst, src, bytes)
            } else {
                memset(dst, 0, bytes)
            }
        }
        return noErr
    }
}

// MARK: - The real-time graph

/// One built mix: an AVAudioEngine in real-time manual rendering mode whose
/// output is the plan's pack (Main + printed buses + device buses), plus the
/// device routes. Swapped whole when a live mix change needs a rebuild.
final class LiveRenderer {
    let plan: MixPlan
    let engine = AVAudioEngine()
    let graph: MixGraph
    let block: AVAudioEngineManualRenderingBlock
    let pack: UnsafeMutableAudioBufferListPointer
    let packData: UnsafeMutablePointer<Float>
    let routes: UnsafeMutablePointer<OutputRoute>
    let routeCount: Int
    let maxFrames: Int

    init(plan: MixPlan, input: LiveInput, sessionDir: URL, inProcess: Bool, routes: [OutputRoute]) throws {
        self.plan = plan
        maxFrames = maxLiveBufferFrames
        let rate = Double(plan.sampleRate)
        let packFormat = try matrixFormat(sampleRate: rate, channels: plan.outputChannelCount)
        do {
            try engine.enableManualRenderingMode(.realtime, format: packFormat, maximumFrameCount: AVAudioFrameCount(maxFrames))
        } catch {
            throw EngineError(code: "engine", message: "Real-time mixing is unavailable (\(error.localizedDescription)) — update macOS and try again.")
        }
        graph = try MixGraph(plan: plan, engine: engine, options: GraphOptions(sessionDir: sessionDir, inProcess: inProcess, liveInput: input))
        try tryObjC { [engine, graph] in engine.connect(graph.outputNode, to: engine.outputNode, format: packFormat) }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            throw EngineError(code: "engine", message: "The live mix did not start (\(error.localizedDescription)) — remove plugins one at a time to find the one that fails.")
        }
        block = engine.manualRenderingBlock
        let width = plan.outputChannelCount
        packData = .allocate(capacity: width * maxFrames)
        packData.initialize(repeating: 0, count: width * maxFrames)
        pack = AudioBufferList.allocate(maximumBuffers: width)
        for c in 0..<width {
            pack[c] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(maxFrames * MemoryLayout<Float>.size),
                                  mData: UnsafeMutableRawPointer(packData + c * maxFrames))
        }
        routeCount = routes.count
        self.routes = .allocate(capacity: max(1, routes.count))
        for (i, r) in routes.enumerated() { self.routes[i] = r }
    }

    /// Plugin latency (seconds) by insert node id.
    var insertLatency: [String: Double] {
        Dictionary(uniqueKeysWithValues: graph.inserts.map { ($0.id, $0.unit.auAudioUnit.latency) })
    }

    func stop() { engine.stop() }

    deinit {
        engine.stop()
        packData.deallocate()
        free(pack.unsafeMutablePointer)
        routes.deallocate()
    }
}

// MARK: - The I/O cycle

/// Everything the I/O thread touches. `process` is the whole real-time path.
public final class LiveCore {
    let input: LiveInput
    let ring: OpaquePointer
    let stats: OpaquePointer
    let slot: OpaquePointer
    let stemColumns: UnsafeMutablePointer<Int>
    let stemWidth: Int
    let packWidth: Int
    let frameWidth: Int
    let maxFrames = maxLiveBufferFrames
    let scratch: UnsafeMutablePointer<Float>
    let silence: UnsafeMutablePointer<Float>
    let nanosPerFrame: Double
    /// Frames the ring could not take yet (I/O thread only).
    private var pendingGap = 0

    init(input: LiveInput, sampleRate: Int, packWidth: Int) {
        self.input = input
        let columns = input.sourceChannels.flatMap { $0 }
        stemWidth = columns.count
        self.packWidth = packWidth
        frameWidth = columns.count + packWidth
        stemColumns = .allocate(capacity: max(1, columns.count))
        for (i, c) in columns.enumerated() { stemColumns[i] = c }
        scratch = .allocate(capacity: frameWidth * maxFrames)
        scratch.initialize(repeating: 0, count: frameWidth * maxFrames)
        silence = .allocate(capacity: maxFrames)
        silence.initialize(repeating: 0, count: maxFrames)
        ring = SBRingCreate(Int(liveRingSeconds * Double(sampleRate)) * frameWidth)
        stats = SBLiveStatsCreate()
        slot = SBSlotCreate()
        nanosPerFrame = nanosPerSecond / Double(sampleRate)
    }

    deinit {
        stemColumns.deallocate()
        scratch.deallocate()
        silence.deallocate()
        SBRingDestroy(ring)
        SBLiveStatsDestroy(stats)
        SBSlotDestroy(slot)
    }

    /// Whole frames the ring can take now (file drivers wait on this).
    public var ringFreeFrames: Int { SBRingFree(ring) / frameWidth }

    /// One I/O cycle. `output`, when given, is the device's output buffer.
    public func process(_ inData: UnsafePointer<AudioBufferList>, frames requested: Int,
                        output: UnsafeMutablePointer<AudioBufferList>?) {
        let start = SBNowNanos()
        let frames = min(requested, maxFrames)
        let bytes = frames * MemoryLayout<Float>.size
        input.list = inData
        let inList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))

        var renderer: LiveRenderer?
        if let raw = SBSlotAcquire(slot) { renderer = Unmanaged<LiveRenderer>.fromOpaque(raw).takeUnretainedValue() }
        var rendered = false
        if let r = renderer {
            for c in 0..<packWidth {
                r.pack[c].mDataByteSize = UInt32(bytes)
                r.pack[c].mData = UnsafeMutableRawPointer(r.packData + c * maxFrames)
            }
            var err: OSStatus = noErr
            let status = r.block(AVAudioFrameCount(frames), r.pack.unsafeMutablePointer, &err)
            if status == .success { rendered = true } else { SBLiveStatsAddRenderError(stats) }
        }

        if let output {
            let out = UnsafeMutableAudioBufferListPointer(output)
            for b in 0..<out.count { if let d = out[b].mData { memset(d, 0, Int(out[b].mDataByteSize)) } }
            if rendered, let r = renderer {
                for i in 0..<r.routeCount {
                    let route = r.routes[i]
                    guard route.deviceChannel < out.count, let d = out[route.deviceChannel].mData,
                          let s = r.pack[route.packChannel].mData else { continue }
                    let dst = d.assumingMemoryBound(to: Float.self)
                    let src = s.assumingMemoryBound(to: Float.self)
                    let n = min(frames, Int(out[route.deviceChannel].mDataByteSize) / MemoryLayout<Float>.size)
                    for f in 0..<n { dst[f] += route.gain * src[f] }
                }
            }
        }

        // Interleave stems then pack into whole frames for the writer.
        let w = frameWidth
        for c in 0..<stemWidth {
            let ch = stemColumns[c]
            let src = ch < inList.count ? inList[ch].mData?.assumingMemoryBound(to: Float.self) : nil
            let s = src ?? silence
            for f in 0..<frames { scratch[f * w + c] = s[f] }
        }
        for c in 0..<packWidth {
            let p = rendered ? renderer?.pack[c].mData?.assumingMemoryBound(to: Float.self) : nil
            let s = p ?? silence
            for f in 0..<frames { scratch[f * w + stemWidth + c] = s[f] }
        }
        SBSlotRelease(slot)
        input.list = nil

        if pendingGap > 0 {
            let room = SBRingFree(ring) / w - frames
            let fill = min(pendingGap, max(0, room))
            if fill > 0, SBRingWriteZeros(ring, fill * w) { pendingGap -= fill }
        }
        if pendingGap > 0 || !SBRingWrite(ring, scratch, frames * w) {
            pendingGap += frames
            SBLiveStatsAddDropped(stats, UInt64(frames))
        }
        SBLiveStatsAddCallback(stats, SBNowNanos() - start, UInt64(Double(frames) * nanosPerFrame))
    }
}

// MARK: - Disk writer + meters

private let wavSettingsBitDepth = 24

func wavSettings(rate: Double, channels: Int) -> [String: Any] {
    [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: channels,
     AVLinearPCMBitDepthKey: wavSettingsBitDepth, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
     AVLinearPCMIsNonInterleaved: false]
}

/// One WAV the writer fills from ring columns.
final class ColumnFile {
    let id: String
    let url: URL
    let columns: [Int]
    var file: AVAudioFile?
    let buffer: AVAudioPCMBuffer
    var level = LevelAccumulator()
    init(id: String, url: URL, columns: [Int], rate: Double) throws {
        self.id = id; self.url = url; self.columns = columns
        let f = try AVAudioFile(forWriting: url, settings: wavSettings(rate: rate, channels: columns.count),
                                commonFormat: .pcmFormatFloat32, interleaved: false)
        file = f
        buffer = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(writerChunkFrames))!
    }
}

/// Drains the ring on its own thread into the stem and print WAVs, and emits
/// meters and xrun counts at the meter interval.
final class LiveWriter {
    let core: LiveCore
    let stems: [ColumnFile]
    let prints: [ColumnFile]
    /// Device-only bus pairs: metered, not written.
    var meteredOnly: [(id: String, columns: [Int], level: LevelAccumulator)]
    let meterFrames: Int
    let emit: (EngineEvent) -> Void
    private(set) var frames = 0
    private var stopping = false
    private let stoppingLock = NSLock()
    private let done = DispatchSemaphore(value: 0)
    private var failed: Set<String> = []
    private var lastXruns = LiveXruns(overloads: 0, renderErrors: 0, droppedFrames: 0)

    init(core: LiveCore, live: LiveSession, sessionDir: URL, printDir: URL, plan: MixPlan, meterInterval: Double,
         emit: @escaping (EngineEvent) -> Void) throws {
        self.core = core
        self.emit = emit
        let rate = Double(plan.sampleRate)
        meterFrames = max(1, Int(meterInterval * rate))
        var col = 0
        var stems: [ColumnFile] = []
        do {
            try FileManager.default.createDirectory(at: sessionDir, withIntermediateDirectories: true)
            for (i, t) in live.manifest.tracks.enumerated() {
                let n = live.sourceChannels[i].count
                stems.append(try ColumnFile(id: t.id, url: sessionDir.appendingPathComponent(t.file), columns: Array(col..<col + n), rate: rate))
                col += n
            }
        } catch {
            throw EngineError(code: "output", message: "Could not create the stems in \(sessionDir.path) (\(error.localizedDescription)) — pick a recording folder you can write to.")
        }
        let base = core.stemWidth
        var prints: [ColumnFile] = []
        do {
            if !plan.outputs.isEmpty { try FileManager.default.createDirectory(at: printDir, withIntermediateDirectories: true) }
            for o in plan.outputs {
                prints.append(try ColumnFile(id: o.id, url: printDir.appendingPathComponent(o.fileName),
                                             columns: [base + o.channelOffset, base + o.channelOffset + 1], rate: rate))
            }
        } catch {
            throw EngineError(code: "output", message: "Could not create the print files in \(printDir.path) (\(error.localizedDescription)) — pick a recording folder you can write to.")
        }
        let printedWidth = plan.outputs.count * 2
        meteredOnly = plan.deviceFeeds.filter { $0.packOffset >= printedWidth }.map {
            ($0.id, [base + $0.packOffset, base + $0.packOffset + 1], LevelAccumulator())
        }
        self.stems = stems
        self.prints = prints
    }

    func start() {
        let t = Thread { [self] in run() }
        t.name = "sb-live-writer"
        t.qualityOfService = .userInitiated
        t.start()
    }

    /// Call after the driver stopped: drains what is left, then closes files.
    func finish() {
        stoppingLock.lock(); stopping = true; stoppingLock.unlock()
        done.wait()
        for f in stems + prints { f.file = nil } // closing finalises the WAV header
    }

    private var isStopping: Bool { stoppingLock.lock(); defer { stoppingLock.unlock() }; return stopping }

    private func run() {
        let w = core.frameWidth
        let chunk = UnsafeMutablePointer<Float>.allocate(capacity: writerChunkFrames * w)
        defer { chunk.deallocate(); done.signal() }
        var sinceMeter = 0
        while true {
            let available = SBRingAvailable(core.ring) / w
            if available == 0 {
                if isStopping { break }
                usleep(writerIdleMicros)
                continue
            }
            let n = min(available, writerChunkFrames)
            _ = SBRingRead(core.ring, chunk, n * w)
            for f in stems { write(f, chunk, n, w) }
            for f in prints { write(f, chunk, n, w) }
            for i in meteredOnly.indices {
                for c in meteredOnly[i].columns {
                    for k in 0..<n { meteredOnly[i].level.add(sample: chunk[k * w + c]) }
                }
            }
            frames += n
            sinceMeter += n
            if sinceMeter >= meterFrames {
                sinceMeter = 0
                emitMeters()
            }
        }
        emitXrunsIfChanged()
    }

    private func write(_ f: ColumnFile, _ chunk: UnsafeMutablePointer<Float>, _ n: Int, _ w: Int) {
        let data = f.buffer.floatChannelData!
        for (k, col) in f.columns.enumerated() {
            let dst = data[k]
            for i in 0..<n { dst[i] = chunk[i * w + col] }
            f.level.add(UnsafeBufferPointer(start: dst, count: n))
        }
        f.buffer.frameLength = AVAudioFrameCount(n)
        guard let file = f.file, !failed.contains(f.id) else { return }
        do { try file.write(from: f.buffer) } catch {
            failed.insert(f.id)
            emit(.warning("Writing \(f.url.lastPathComponent) failed (\(error.localizedDescription)) — free up disk space; the other files keep recording."))
        }
    }

    private func emitMeters() {
        let tracks = stems.map { f -> LiveLevel in
            defer { f.level.reset() }
            return LiveLevel(id: f.id, peakDb: levelDb(f.level.peak), rmsDb: levelDb(f.level.rms))
        }
        var buses = prints.map { f -> LiveLevel in
            defer { f.level.reset() }
            return LiveLevel(id: f.id, peakDb: levelDb(f.level.peak), rmsDb: levelDb(f.level.rms))
        }
        for i in meteredOnly.indices {
            buses.append(LiveLevel(id: meteredOnly[i].id, peakDb: levelDb(meteredOnly[i].level.peak), rmsDb: levelDb(meteredOnly[i].level.rms)))
            meteredOnly[i].level.reset()
        }
        let s = SBLiveStatsRead(core.stats, true)
        emit(.meters(tracks: tracks, buses: buses, load: LiveLoad(average: s.windowLoad, peak: s.windowPeakLoad)))
        emitXrunsIfChanged()
    }

    private func emitXrunsIfChanged() {
        let x = currentXruns(core)
        if x != lastXruns {
            lastXruns = x
            emit(.xrun(x))
        }
    }
}

func currentXruns(_ core: LiveCore) -> LiveXruns {
    let s = SBLiveStatsRead(core.stats, false)
    return LiveXruns(overloads: Int(s.overloads), renderErrors: Int(s.renderErrors), droppedFrames: Int(s.droppedFrames))
}

// MARK: - Drivers

/// Where the I/O cycles come from: a CoreAudio device (HALDriver) or a WAV
/// (FileDriver, for tests and CI where there is no interface).
public protocol LiveDriver: AnyObject {
    var deviceName: String { get }
    var sampleRate: Int { get }
    var inputChannels: Int { get }
    /// 0 when nothing plays out.
    var outputChannels: Int { get }
    var bufferFrames: Int { get }
    /// Device latency + safety offset, per side.
    var inputLatencyFrames: Int { get }
    var outputLatencyFrames: Int { get }
    /// The input ran out (file) or the device went away.
    var ended: Bool { get }
    func start(_ core: LiveCore) throws
    func stop()
}

// MARK: - The take

/// Owns one live take: graph, I/O core, writer, and hot-swaps of the mix.
public final class LiveTake {
    let request: LiveRequest
    let driver: LiveDriver
    let emit: (EngineEvent) -> Void
    let sessionDir: URL
    let printDir: URL
    let live: LiveSession
    let input: LiveInput
    private(set) var plan: MixPlan
    private var renderer: LiveRenderer
    let core: LiveCore
    let writer: LiveWriter
    private let started = Date()
    private let startCPU = processCPUSeconds()
    private let createdAt: String

    public init(_ request: LiveRequest, driver: LiveDriver, emit: @escaping (EngineEvent) -> Void) throws {
        self.request = request
        self.driver = driver
        self.emit = emit
        sessionDir = URL(fileURLWithPath: request.sessionDir)
        printDir = URL(fileURLWithPath: request.printDir ?? sessionDir.appendingPathComponent("print").path)
        createdAt = isoNow()
        let tracks: [LiveTrackSpec]
        do {
            tracks = try parseLiveTracks(request.channels, labels: request.labels, inputChannels: driver.inputChannels)
        } catch {
            throw EngineError(code: "tracks", message: error.localizedDescription)
        }
        let taken = Set((try? FileManager.default.contentsOfDirectory(atPath: sessionDir.path)) ?? [])
        live = liveSession(tracks: tracks, sampleRate: driver.sampleRate, taken: taken)
        let mix = try LiveTake.loadMix(request.mixPath, live.manifest)
        plan = try LiveTake.plan(mix, live.manifest)
        input = LiveInput(sourceChannels: live.sourceChannels)
        renderer = try LiveTake.renderer(plan, input, sessionDir, request.inProcess, driver, emit)
        core = LiveCore(input: input, sampleRate: driver.sampleRate, packWidth: plan.outputChannelCount)
        writer = try LiveWriter(core: core, live: live, sessionDir: sessionDir, printDir: printDir, plan: plan,
                                meterInterval: request.meterInterval, emit: emit)
        SBSlotStore(core.slot, Unmanaged.passRetained(renderer).toOpaque())
    }

    static func loadMix(_ path: String?, _ session: SessionManifest) throws -> SessionMix {
        guard let path else { return defaultSessionMix(session) }
        guard let data = FileManager.default.contents(atPath: path) else {
            throw EngineError(code: "mix-unreadable", message: "Could not read \(path) — save the mix again, then press Record.")
        }
        do { return try JSONDecoder().decode(SessionMix.self, from: data) } catch {
            throw EngineError(code: "mix-unreadable", message: "\(path) is not a valid session mix — re-save the mix, then press Record.")
        }
    }

    static func plan(_ mix: SessionMix, _ session: SessionManifest) throws -> MixPlan {
        do {
            return try buildMixPlan(mix: mix, session: session, insertSupportsMono: insertSupportsMono, liveOutputs: true)
        } catch let MixPlanError.invalidMix(errs) {
            throw EngineError(code: "invalid-mix", message: errs.joined(separator: " "))
        }
    }

    static func renderer(_ plan: MixPlan, _ input: LiveInput, _ dir: URL, _ inProcess: Bool, _ driver: LiveDriver,
                         _ emit: (EngineEvent) -> Void) throws -> LiveRenderer {
        var routes: [OutputRoute] = []
        if driver.outputChannels > 0 {
            let r = deviceOutputRoutes(plan, outputChannels: driver.outputChannels)
            r.warnings.forEach { emit(.warning($0)) }
            routes = r.routes
        }
        return try LiveRenderer(plan: plan, input: input, sessionDir: dir, inProcess: inProcess, routes: routes)
    }

    public func start() throws {
        writer.start()
        try driver.start(core)
        let plugin = worstPathLatency(plan, nodeLatency: renderer.insertLatency)
        let latency = latencyReport(sampleRate: driver.sampleRate, bufferFrames: driver.bufferFrames,
                                    inputDeviceFrames: driver.inputLatencyFrames,
                                    outputDeviceFrames: driver.outputChannels > 0 ? driver.outputLatencyFrames : nil,
                                    pluginSeconds: plugin)
        emit(.started(LiveStarted(device: driver.deviceName, sampleRate: driver.sampleRate, bufferFrames: driver.bufferFrames,
                                  inputChannels: driver.inputChannels, outputChannels: driver.outputChannels,
                                  playOut: driver.outputChannels > 0, stems: stemFiles, prints: printFiles, latency: latency)))
    }

    var stemFiles: [RenderedFile] { writer.stems.map { RenderedFile(id: $0.id, path: $0.url.path) } }
    var printFiles: [RenderedFile] { writer.prints.map { RenderedFile(id: $0.id, path: $0.url.path) } }

    /// A stdin set-mix: level-only changes land in place; anything else builds
    /// a new graph beside the running one and swaps it in. A mix that is
    /// invalid or changes what is printed is refused with a warning and the
    /// take keeps the mix it has.
    public func apply(_ mix: SessionMix) {
        let next: MixPlan
        do { next = try LiveTake.plan(mix, live.manifest) } catch {
            emit(.warning("Kept the current mix: \(error.localizedDescription)"))
            return
        }
        if let refusal = printLayoutChange(from: plan, to: next) {
            emit(.warning(refusal))
            return
        }
        if next.deviceFeeds == plan.deviceFeeds, let updates = liveGainUpdates(from: plan, to: next) {
            for (id, gains) in updates { renderer.graph.matrices[id]?.setGains(gains) }
            plan = next
            emit(.mixApplied(rebuilt: false))
            return
        }
        let fresh: LiveRenderer
        do { fresh = try LiveTake.renderer(next, input, sessionDir, request.inProcess, driver, emit) } catch {
            emit(.warning("Kept the current mix: \(error.localizedDescription)"))
            return
        }
        let old = renderer
        SBSlotStore(core.slot, Unmanaged.passRetained(fresh).toOpaque())
        _ = SBSlotWaitIdle(core.slot, swapTimeoutMs)
        renderer = fresh
        plan = next
        old.stop()
        Unmanaged.passUnretained(old).release()
        emit(.mixApplied(rebuilt: true))
    }

    /// Stops the input, drains and closes every file, writes session.json.
    public func stop() -> LiveStopped {
        driver.stop()
        _ = SBSlotWaitIdle(core.slot, swapTimeoutMs)
        writer.finish()
        SBSlotStore(core.slot, nil)
        renderer.stop()
        Unmanaged.passUnretained(renderer).release()
        let manifestURL = sessionDir.appendingPathComponent("session.json")
        let json = sessionJSON(name: sessionDir.lastPathComponent, createdAt: createdAt, live: live, frames: writer.frames)
        do { try json.write(to: manifestURL) } catch {
            emit(.warning("Could not write session.json (\(error.localizedDescription)) — the stems are saved; record a short take to rebuild it."))
        }
        let wall = Date().timeIntervalSince(started)
        let s = SBLiveStatsRead(core.stats, false)
        return LiveStopped(stems: stemFiles, prints: printFiles, sessionJson: manifestURL.path, frames: writer.frames,
                           seconds: Double(writer.frames) / Double(driver.sampleRate), xruns: currentXruns(core),
                           load: LiveLoad(average: s.totalLoad, peak: s.peakLoad),
                           cpuPercent: wall > 0 ? 100 * (processCPUSeconds() - startCPU) / wall : 0)
    }
}

func processCPUSeconds() -> Double {
    var usage = rusage()
    getrusage(RUSAGE_SELF, &usage)
    let t = { (v: timeval) in Double(v.tv_sec) + Double(v.tv_usec) / 1e6 }
    return t(usage.ru_utime) + t(usage.ru_stime)
}

/// stream.py's createdAt: UTC ISO-8601 with milliseconds.
func isoNow() -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    f.timeZone = TimeZone(identifier: "UTC")
    return f.string(from: Date())
}
