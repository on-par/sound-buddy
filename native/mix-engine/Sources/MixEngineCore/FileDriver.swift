// SPDX-License-Identifier: MIT
// A LiveDriver fed from a multichannel WAV instead of an interface (ADR-0174).
// It runs the exact real-time path (LiveCore.process) on its own thread, so
// CI and machines without hardware exercise recording, the print, meters,
// set-mix and SIGTERM end to end. With --output-file it also captures what
// the device outputs would carry, so output routing is testable too. What it
// cannot show: device clocking, real xruns, and true round-trip latency.
import AVFoundation
import MixPlan

/// I/O buffer a file-backed run uses when --buffer is not given.
public let defaultFileBufferFrames = 512
/// How long the file thread waits for the writer to free ring space (µs).
let fileBackpressureMicros: useconds_t = 1_000

public final class FileDriver: LiveDriver {
    public let deviceName: String
    public let sampleRate: Int
    public let inputChannels: Int
    public let outputChannels: Int
    public let bufferFrames: Int
    public let inputLatencyFrames = 0
    public let outputLatencyFrames = 0
    private let file: AVAudioFile
    private let pace: Bool
    private var outputFile: AVAudioFile?
    private let stopLock = NSLock()
    private var stopFlag = false
    private var endedFlag = false
    private var thread: Thread?
    private let finished = DispatchSemaphore(value: 0)

    public init(input: URL, pace: Bool, bufferFrames: Int?, outputFile: URL?, outputChannels: Int?) throws {
        do {
            file = try AVAudioFile(forReading: input, commonFormat: .pcmFormatFloat32, interleaved: false)
        } catch {
            throw EngineError(code: "input", message: "Could not read \(input.path) (\(error.localizedDescription)) — pass a WAV file to --input-file.")
        }
        deviceName = "file:\(input.lastPathComponent)"
        sampleRate = Int(file.processingFormat.sampleRate)
        inputChannels = Int(file.processingFormat.channelCount)
        self.pace = pace
        self.bufferFrames = bufferFrames ?? defaultFileBufferFrames
        if let outputFile, let n = outputChannels {
            do {
                self.outputFile = try AVAudioFile(forWriting: outputFile, settings: wavSettings(rate: Double(sampleRate), channels: n),
                                                  commonFormat: .pcmFormatFloat32, interleaved: false)
            } catch {
                throw EngineError(code: "output", message: "Could not write \(outputFile.path) (\(error.localizedDescription)) — pick a folder you can write to.")
            }
            self.outputChannels = n
        } else {
            self.outputFile = nil
            self.outputChannels = 0
        }
    }

    public var ended: Bool { stopLock.lock(); defer { stopLock.unlock() }; return endedFlag }
    private var stopping: Bool { stopLock.lock(); defer { stopLock.unlock() }; return stopFlag }

    public func start(_ core: LiveCore) throws {
        let t = Thread { [self] in run(core) }
        t.name = "sb-live-file-input"
        t.qualityOfService = .userInteractive
        thread = t
        t.start()
    }

    private func run(_ core: LiveCore) {
        defer { finished.signal() }
        let frames = AVAudioFrameCount(bufferFrames)
        let inBuf = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames)!
        let outBuf = outputFile.map { AVAudioPCMBuffer(pcmFormat: $0.processingFormat, frameCapacity: frames)! }
        let period = Double(bufferFrames) / Double(sampleRate)
        let begin = Date()
        var cycles = 0.0
        while !stopping {
            do { try file.read(into: inBuf, frameCount: frames) } catch { break }
            let n = Int(inBuf.frameLength)
            if n == 0 { break }
            while core.ringFreeFrames < n && !stopping { usleep(fileBackpressureMicros) }
            if let outBuf {
                outBuf.frameLength = AVAudioFrameCount(n)
                core.process(inBuf.audioBufferList, frames: n, output: outBuf.mutableAudioBufferList)
                try? outputFile?.write(from: outBuf)
            } else {
                core.process(inBuf.audioBufferList, frames: n, output: nil)
            }
            if pace {
                cycles += 1
                let wait = begin.addingTimeInterval(cycles * period).timeIntervalSinceNow
                if wait > 0 { usleep(useconds_t(wait * 1e6)) }
            }
        }
        stopLock.lock(); endedFlag = true; stopLock.unlock()
    }

    public func stop() {
        stopLock.lock(); stopFlag = true; stopLock.unlock()
        if thread != nil { finished.wait(); thread = nil }
        outputFile = nil // closing finalises the WAV header
    }
}
