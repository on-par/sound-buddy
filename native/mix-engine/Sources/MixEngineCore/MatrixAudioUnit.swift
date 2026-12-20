// SPDX-License-Identifier: MIT
// The engine's own gain stage: an in-process AUv3 with N input buses, each
// multiplied by its own [out][in] gain matrix and summed into one output.
// Faders, pan, sends, bus sums and the final output pack are all this node
// (see MixPlan.swift), so the mix laws are exact sample math — not whatever
// pan law AVAudioMixerNode happens to use. Gains live in a preallocated
// buffer the render block reads, so a live engine can change them later
// without rebuilding the graph.
import AVFoundation
import AudioToolbox
import MixPlan

let matrixComponentDescription = AudioComponentDescription(
    componentType: kAudioUnitType_Mixer,
    componentSubType: fourCC("sbmx"),
    componentManufacturer: fourCC("SBud"),
    componentFlags: 0,
    componentFlagsMask: 0
)

private let maxChannelsPerInput = 2

/// Everything the render block touches, kept off `self` so rendering never
/// messages Objective-C.
final class MatrixRenderState {
    let inputChannels: [Int]
    let outputChannels: Int
    let maxFrames: Int
    /// gains[((bus * outputChannels) + out) * maxChannelsPerInput + in]
    let gains: UnsafeMutablePointer<Float>
    let gainCount: Int
    /// One scratch buffer per input bus: maxChannelsPerInput * maxFrames floats.
    let scratch: [UnsafeMutablePointer<Float>]
    let lists: [UnsafeMutableAudioBufferListPointer]
    /// Output storage for when the host passes nil mData (AUv3 contract).
    let outScratch: UnsafeMutablePointer<Float>

    init(inputs: [Int], outputChannels: Int, maxFrames: Int) {
        inputChannels = inputs
        self.outputChannels = outputChannels
        self.maxFrames = maxFrames
        gainCount = max(1, inputs.count * outputChannels * maxChannelsPerInput)
        gains = .allocate(capacity: gainCount)
        gains.initialize(repeating: 0, count: gainCount)
        scratch = inputs.map { _ in
            let p = UnsafeMutablePointer<Float>.allocate(capacity: maxChannelsPerInput * maxFrames)
            p.initialize(repeating: 0, count: maxChannelsPerInput * maxFrames)
            return p
        }
        lists = inputs.map { AudioBufferList.allocate(maximumBuffers: max(1, $0)) }
        outScratch = .allocate(capacity: max(1, outputChannels) * maxFrames)
        outScratch.initialize(repeating: 0, count: max(1, outputChannels) * maxFrames)
    }

    deinit {
        gains.deallocate()
        scratch.forEach { $0.deallocate() }
        outScratch.deallocate()
        lists.forEach { free($0.unsafeMutablePointer) }
    }

    func setGains(_ m: [[[Float]]]) {
        for b in 0..<inputChannels.count {
            for o in 0..<outputChannels {
                for i in 0..<maxChannelsPerInput {
                    let v: Float = (b < m.count && o < m[b].count && i < m[b][o].count) ? m[b][o][i] : 0
                    gains[((b * outputChannels) + o) * maxChannelsPerInput + i] = v
                }
            }
        }
    }
}

public final class MatrixAudioUnit: AUAudioUnit {
    private var inBusArray: AUAudioUnitBusArray!
    private var outBusArray: AUAudioUnitBusArray!
    private(set) var spec = MatrixSpec(inputs: [], outputChannels: 2, gains: [])
    private var sampleRate: Double = 48_000
    private var renderState: MatrixRenderState?

    public override init(componentDescription: AudioComponentDescription,
                         options: AudioComponentInstantiationOptions = []) throws {
        try super.init(componentDescription: componentDescription, options: options)
        let fmt = try matrixFormat(sampleRate: 48_000, channels: 2)
        inBusArray = AUAudioUnitBusArray(audioUnit: self, busType: .input, busses: [])
        outBusArray = AUAudioUnitBusArray(audioUnit: self, busType: .output, busses: [try AUAudioUnitBus(format: fmt)])
        maximumFramesToRender = 4096
    }

    public override var inputBusses: AUAudioUnitBusArray { inBusArray }
    public override var outputBusses: AUAudioUnitBusArray { outBusArray }
    public override var canProcessInPlace: Bool { false }

    /// Shapes the buses for `spec`. Call before the node is attached.
    func configure(_ spec: MatrixSpec, sampleRate: Double) throws {
        self.spec = spec
        self.sampleRate = sampleRate
        inBusArray.replaceBusses(try spec.inputs.map { try AUAudioUnitBus(format: matrixFormat(sampleRate: sampleRate, channels: $0)) })
        outBusArray.replaceBusses([try AUAudioUnitBus(format: matrixFormat(sampleRate: sampleRate, channels: spec.outputChannels))])
    }

    /// Live gain change (used by later real-time slices; offline sets once).
    public func setGains(_ gains: [[[Float]]]) {
        spec.gains = gains
        renderState?.setGains(gains)
    }

    public override func allocateRenderResources() throws {
        try super.allocateRenderResources()
        let state = MatrixRenderState(inputs: spec.inputs, outputChannels: spec.outputChannels,
                                      maxFrames: Int(maximumFramesToRender))
        state.setGains(spec.gains)
        renderState = state
    }

    public override func deallocateRenderResources() {
        super.deallocateRenderResources()
        renderState = nil
    }

    public override var internalRenderBlock: AUInternalRenderBlock {
        { [weak self] flags, timestamp, frameCount, _, outputData, _, pullInputBlock in
            guard let state = self?.renderState else { return kAudioUnitErr_Uninitialized }
            return matrixRender(state, flags, timestamp, frameCount, outputData, pullInputBlock)
        }
    }
}

private func matrixRender(_ state: MatrixRenderState,
                          _ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
                          _ timestamp: UnsafePointer<AudioTimeStamp>,
                          _ frameCount: AUAudioFrameCount,
                          _ outputData: UnsafeMutablePointer<AudioBufferList>,
                          _ pullInputBlock: AURenderPullInputBlock?) -> AUAudioUnitStatus {
    let frames = Int(frameCount)
    guard frames <= state.maxFrames else { return kAudioUnitErr_TooManyFramesToProcess }
    let out = UnsafeMutableAudioBufferListPointer(outputData)
    let bytes = UInt32(frames * MemoryLayout<Float>.size)
    for o in 0..<out.count {
        if out[o].mData == nil {
            guard o < state.outputChannels else { return kAudioUnitErr_InvalidParameter }
            out[o].mData = UnsafeMutableRawPointer(state.outScratch + o * state.maxFrames)
        }
        let p = out[o].mData!.assumingMemoryBound(to: Float.self)
        out[o].mDataByteSize = bytes
        p.update(repeating: 0, count: frames)
    }
    for b in 0..<state.inputChannels.count {
        let ch = state.inputChannels[b]
        let list = state.lists[b]
        let base = state.scratch[b]
        for i in 0..<ch {
            list[i] = AudioBuffer(mNumberChannels: 1, mDataByteSize: bytes,
                                  mData: UnsafeMutableRawPointer(base + i * state.maxFrames))
        }
        var pullFlags = AudioUnitRenderActionFlags()
        let status = pullInputBlock?(&pullFlags, timestamp, frameCount, b, list.unsafeMutablePointer) ?? kAudioUnitErr_NoConnection
        if status != noErr { continue } // an unconnected or silent input contributes nothing
        let got = min(ch, list.count)
        for o in 0..<min(out.count, state.outputChannels) {
            let dst = out[o].mData!.assumingMemoryBound(to: Float.self)
            for i in 0..<got {
                let g = state.gains[((b * state.outputChannels) + o) * maxChannelsPerInput + i]
                if g == 0 { continue }
                guard let src = list[i].mData?.assumingMemoryBound(to: Float.self) else { continue }
                for n in 0..<frames { dst[n] += g * src[n] }
            }
        }
    }
    _ = flags
    return noErr
}

/// Deinterleaved float32; discrete channel layout above stereo.
func matrixFormat(sampleRate: Double, channels: Int) throws -> AVAudioFormat {
    if channels <= 2 {
        if let f = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: AVAudioChannelCount(channels)) { return f }
    } else if let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels)) {
        return AVAudioFormat(standardFormatWithSampleRate: sampleRate, channelLayout: layout)
    }
    throw EngineError(code: "engine", message: "Could not describe a \(channels)-channel \(Int(sampleRate)) Hz format — this Mac's audio system refused it.")
}

private let registerMatrixOnce: Void = {
    AUAudioUnit.registerSubclass(MatrixAudioUnit.self, as: matrixComponentDescription,
                                 name: "Sound Buddy: Matrix", version: 1)
}()

/// Instantiates a configured matrix node (in-process: it is our own code).
func makeMatrixNode(_ spec: MatrixSpec, sampleRate: Double) throws -> (AVAudioUnit, MatrixAudioUnit) {
    _ = registerMatrixOnce
    let unit = try instantiateAudioUnit(matrixComponentDescription, options: [])
    guard let matrix = unit.auAudioUnit as? MatrixAudioUnit else {
        throw EngineError(code: "engine", message: "The internal mix node did not load — reinstall Sound Buddy.")
    }
    try matrix.configure(spec, sampleRate: sampleRate)
    return (unit, matrix)
}

/// Synchronous wrapper over AVAudioUnit.instantiate (its completion runs on
/// an internal queue, never the caller's, so waiting here is safe).
func instantiateAudioUnit(_ desc: AudioComponentDescription,
                          options: AudioComponentInstantiationOptions) throws -> AVAudioUnit {
    let done = DispatchSemaphore(value: 0)
    var result: AVAudioUnit?
    var failure: Error?
    AVAudioUnit.instantiate(with: desc, options: options) { unit, error in
        result = unit
        failure = error
        done.signal()
    }
    done.wait()
    if let unit = result { return unit }
    throw failure ?? EngineError(code: "plugin-failed", message: "The Audio Unit did not load.")
}
