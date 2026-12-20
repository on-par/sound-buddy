// SPDX-License-Identifier: MIT
// The hardware LiveDriver (ADR-0174): one AUHAL (kAudioUnitSubType_HALOutput)
// on one CoreAudio device. Input is always on; output is on only with
// --play-out. Input and output share the device and its clock, which is why a
// different output device is not offered (use an Aggregate Device in Audio
// MIDI Setup for that). With output on, the work runs in the output render
// callback after pulling the input; with output off, in the input callback.
//
// HARDWARE ONLY: nothing here runs in CI. FileDriver covers the same
// LiveCore path without a device; see the PR's hardware checklist.
import AudioToolbox
import CoreAudio
import Foundation
import MixPlan
import SBObjCSupport

struct AudioDevice {
    let id: AudioObjectID
    let name: String
    let uid: String
    let inputChannels: Int
    let outputChannels: Int
}

private func address(_ selector: AudioObjectPropertySelector,
                     _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func stringProperty(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String {
    var addr = address(selector)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &value) == noErr, let v = value else { return "" }
    return v.takeRetainedValue() as String
}

private func uint32Property(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector,
                            _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> UInt32 {
    var addr = address(selector, scope)
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    return AudioObjectGetPropertyData(id, &addr, 0, nil, &size, &value) == noErr ? value : 0
}

private func channelCount(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var addr = address(kAudioDevicePropertyStreamConfiguration, scope)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &addr, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(id, &addr, 0, nil, &size, raw) == noErr else { return 0 }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func audioDevices() -> [AudioDevice] {
    var addr = address(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.map {
        AudioDevice(id: $0, name: stringProperty($0, kAudioObjectPropertyName), uid: stringProperty($0, kAudioDevicePropertyDeviceUID),
                    inputChannels: channelCount($0, kAudioObjectPropertyScopeInput),
                    outputChannels: channelCount($0, kAudioObjectPropertyScopeOutput))
    }
}

/// UID first, then exact name, then case-insensitive name; nil query = the
/// system default input. Names are what PortAudio (stream.py) shows too.
func findInputDevice(_ query: String?) throws -> AudioDevice {
    let all = audioDevices().filter { $0.inputChannels > 0 }
    if let q = query, !q.isEmpty {
        if let d = all.first(where: { $0.uid == q }) ?? all.first(where: { $0.name == q })
            ?? all.first(where: { $0.name.caseInsensitiveCompare(q) == .orderedSame }) {
            return d
        }
        throw EngineError(code: "device-missing", message: "The input \"\(q)\" is not connected — connect the interface, or pick another device on the Record tab.")
    }
    let def = AudioObjectID(uint32Property(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice))
    guard let d = all.first(where: { $0.id == def }) ?? all.first else {
        throw EngineError(code: "device-missing", message: "No input device is connected — connect an interface, then press Record.")
    }
    return d
}

private func check(_ status: OSStatus, _ what: String) throws {
    guard status == noErr else {
        throw EngineError(code: "device", message: "The interface refused \(what) (OSStatus \(status)) — reconnect it, close other apps using it exclusively, then press Record.")
    }
}

public final class HALDriver: LiveDriver {
    public let deviceName: String
    public private(set) var sampleRate: Int
    public let inputChannels: Int
    public let outputChannels: Int
    public private(set) var bufferFrames: Int
    public private(set) var inputLatencyFrames: Int
    public private(set) var outputLatencyFrames: Int
    private let device: AudioDevice
    private var unit: AudioUnit?
    private var core: LiveCore?
    private let inputList: UnsafeMutableAudioBufferListPointer
    private let inputData: UnsafeMutablePointer<Float>
    private let flagLock = NSLock()
    private var deviceGone = false
    private var listeners: [(AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []
    private let listenerQueue = DispatchQueue(label: "sb-live-device")

    public init(device query: String?, playOut: Bool, bufferFrames requested: Int?) throws {
        device = try findInputDevice(query)
        deviceName = device.name
        inputChannels = device.inputChannels
        if playOut && device.outputChannels == 0 {
            throw EngineError(code: "device", message: "\(device.name) has no outputs — turn off Play out, or record from an interface with outputs.")
        }
        outputChannels = playOut ? device.outputChannels : 0
        if let requested {
            var frames = UInt32(requested)
            var addr = address(kAudioDevicePropertyBufferFrameSize)
            _ = AudioObjectSetPropertyData(device.id, &addr, 0, nil, UInt32(MemoryLayout<UInt32>.size), &frames)
        }
        bufferFrames = Int(uint32Property(device.id, kAudioDevicePropertyBufferFrameSize))
        var rate: Float64 = 0
        var addr = address(kAudioDevicePropertyNominalSampleRate)
        var size = UInt32(MemoryLayout<Float64>.size)
        try check(AudioObjectGetPropertyData(device.id, &addr, 0, nil, &size, &rate), "its sample rate")
        sampleRate = Int(rate)
        let devId = device.id
        let side = { (scope: AudioObjectPropertyScope) in
            Int(uint32Property(devId, kAudioDevicePropertyLatency, scope) + uint32Property(devId, kAudioDevicePropertySafetyOffset, scope))
        }
        inputLatencyFrames = 0
        outputLatencyFrames = 0
        let frames = maxLiveBufferFrames
        inputData = .allocate(capacity: max(1, inputChannels) * frames)
        inputData.initialize(repeating: 0, count: max(1, inputChannels) * frames)
        inputList = AudioBufferList.allocate(maximumBuffers: max(1, inputChannels))
        inputLatencyFrames = side(kAudioObjectPropertyScopeInput)
        outputLatencyFrames = side(kAudioObjectPropertyScopeOutput)
        guard bufferFrames > 0, bufferFrames <= maxLiveBufferFrames else {
            throw EngineError(code: "device", message: "\(device.name) uses a \(bufferFrames)-frame buffer; the live mix supports up to \(maxLiveBufferFrames) — lower the buffer size in the interface's settings.")
        }
    }

    deinit {
        inputData.deallocate()
        free(inputList.unsafeMutablePointer)
    }

    public var ended: Bool { flagLock.lock(); defer { flagLock.unlock() }; return deviceGone }

    private func resetInputList(_ frames: Int) {
        for c in 0..<inputChannels {
            inputList[c] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(frames * MemoryLayout<Float>.size),
                                       mData: UnsafeMutableRawPointer(inputData + c * maxLiveBufferFrames))
        }
    }

    public func start(_ core: LiveCore) throws {
        self.core = core
        var desc = AudioComponentDescription(componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_HALOutput,
                                             componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let comp = AudioComponentFindNext(nil, &desc) else {
            throw EngineError(code: "device", message: "macOS's audio device unit is unavailable — restart the Mac and try again.")
        }
        var maybe: AudioUnit?
        try check(AudioComponentInstanceNew(comp, &maybe), "a new audio unit")
        guard let unit = maybe else { throw EngineError(code: "device", message: "macOS did not create the audio device unit — restart the Mac and try again.") }
        self.unit = unit
        let u32 = UInt32(MemoryLayout<UInt32>.size)
        var one: UInt32 = 1
        var out: UInt32 = outputChannels > 0 ? 1 : 0
        try check(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &one, u32), "input")
        try check(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &out, u32), "output")
        var id = device.id
        try check(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &id,
                                       UInt32(MemoryLayout<AudioObjectID>.size)), "being opened")
        var maxFrames = UInt32(maxLiveBufferFrames)
        try check(AudioUnitSetProperty(unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &maxFrames, u32), "the buffer size")
        var inFormat = floatFormat(inputChannels)
        try check(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &inFormat,
                                       UInt32(MemoryLayout<AudioStreamBasicDescription>.size)), "a \(inputChannels)-channel input format")
        let refCon = Unmanaged.passUnretained(self).toOpaque()
        if outputChannels > 0 {
            var outFormat = floatFormat(outputChannels)
            try check(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &outFormat,
                                           UInt32(MemoryLayout<AudioStreamBasicDescription>.size)), "a \(outputChannels)-channel output format")
            var cb = AURenderCallbackStruct(inputProc: halRender, inputProcRefCon: refCon)
            try check(AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb,
                                           UInt32(MemoryLayout<AURenderCallbackStruct>.size)), "the output callback")
        } else {
            var cb = AURenderCallbackStruct(inputProc: halInput, inputProcRefCon: refCon)
            try check(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0, &cb,
                                           UInt32(MemoryLayout<AURenderCallbackStruct>.size)), "the input callback")
        }
        try check(AudioUnitInitialize(unit), "starting")
        watch(kAudioDeviceProcessorOverload) { [weak self] in
            if let s = self?.core?.stats { SBLiveStatsAddOverload(s) }
        }
        watch(kAudioDevicePropertyDeviceIsAlive) { [weak self] in
            guard let self, uint32Property(self.device.id, kAudioDevicePropertyDeviceIsAlive) == 0 else { return }
            self.flagLock.lock(); self.deviceGone = true; self.flagLock.unlock()
        }
        try check(AudioOutputUnitStart(unit), "starting")
    }

    private func floatFormat(_ channels: Int) -> AudioStreamBasicDescription {
        AudioStreamBasicDescription(mSampleRate: Float64(sampleRate), mFormatID: kAudioFormatLinearPCM,
                                    mFormatFlags: kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved,
                                    mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4,
                                    mChannelsPerFrame: UInt32(channels), mBitsPerChannel: 32, mReserved: 0)
    }

    private func watch(_ selector: AudioObjectPropertySelector, _ handler: @escaping () -> Void) {
        var addr = address(selector)
        let block: AudioObjectPropertyListenerBlock = { _, _ in handler() }
        if AudioObjectAddPropertyListenerBlock(device.id, &addr, listenerQueue, block) == noErr {
            listeners.append((addr, block))
        }
    }

    /// Pulls the input for this cycle into `inputList`.
    fileprivate func pull(_ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>, _ ts: UnsafePointer<AudioTimeStamp>,
                          _ frames: UInt32) -> OSStatus {
        guard let unit else { return kAudioUnitErr_Uninitialized }
        resetInputList(Int(frames))
        return AudioUnitRender(unit, flags, ts, 1, frames, inputList.unsafeMutablePointer)
    }

    fileprivate func cycle(_ frames: UInt32, _ output: UnsafeMutablePointer<AudioBufferList>?) {
        core?.process(UnsafePointer(inputList.unsafeMutablePointer), frames: Int(frames), output: output)
    }

    public func stop() {
        if let unit {
            AudioOutputUnitStop(unit)
            AudioUnitUninitialize(unit)
            AudioComponentInstanceDispose(unit)
        }
        unit = nil
        for (addr, block) in listeners {
            var a = addr
            AudioObjectRemovePropertyListenerBlock(device.id, &a, listenerQueue, block)
        }
        listeners = []
    }
}

private func halInput(_ refCon: UnsafeMutableRawPointer, _ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
                      _ ts: UnsafePointer<AudioTimeStamp>, _ bus: UInt32, _ frames: UInt32,
                      _ data: UnsafeMutablePointer<AudioBufferList>?) -> OSStatus {
    let d = Unmanaged<HALDriver>.fromOpaque(refCon).takeUnretainedValue()
    let status = d.pull(flags, ts, frames)
    if status == noErr { d.cycle(frames, nil) }
    return status
}

private func halRender(_ refCon: UnsafeMutableRawPointer, _ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
                       _ ts: UnsafePointer<AudioTimeStamp>, _ bus: UInt32, _ frames: UInt32,
                       _ data: UnsafeMutablePointer<AudioBufferList>?) -> OSStatus {
    let d = Unmanaged<HALDriver>.fromOpaque(refCon).takeUnretainedValue()
    if d.pull(flags, ts, frames) != noErr, let data {
        // No input this cycle: send silence rather than stale samples.
        for b in UnsafeMutableAudioBufferListPointer(data) { if let p = b.mData { memset(p, 0, Int(b.mDataByteSize)) } }
        return noErr
    }
    d.cycle(frames, data)
    return noErr
}
