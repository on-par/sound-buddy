// SPDX-License-Identifier: MIT
// sb-mix-engine — Sound Buddy's native mix helper (ADR-0171, #1936).
// Every stdout line is one JSON event (see MixPlan/CommandLine.swift).
// Exit codes: 0 done, 1 error, 2 usage, 130 cancelled (SIGTERM/SIGINT).
import Foundation
import MixEngineCore
import MixPlan
import SBObjCSupport

let exitError: Int32 = 1
let exitUsage: Int32 = 2
let exitCancelled: Int32 = 130

let emitLock = NSLock()

/// Thread-safe: the live writer thread, the control thread and main all emit.
func emit(_ e: EngineEvent) {
    let line = Data((encodeEvent(e) + "\n").utf8)
    emitLock.lock()
    FileHandle.standardOutput.write(line)
    emitLock.unlock()
}

/// Poll interval of the live main loop (stop, parent death, input end).
let liveLoopMicros: useconds_t = 20_000

/// `live`: record until SIGTERM/SIGINT, a stdin {"cmd":"stop"}, the input
/// ending, or the parent going away; then finalise every file and exit 0.
func runLive(_ req: LiveRequest) -> Int32 {
    SBInstallCancelHandlers()
    let parent = getppid()
    let driver: LiveDriver
    let take: LiveTake
    do {
        if let file = req.inputFile {
            driver = try FileDriver(input: URL(fileURLWithPath: file), pace: req.pace, bufferFrames: req.bufferFrames,
                                    outputFile: req.outputFile.map { URL(fileURLWithPath: $0) }, outputChannels: req.outputChannels)
        } else {
            driver = try HALDriver(device: req.device, playOut: req.playOut, bufferFrames: req.bufferFrames)
        }
        take = try LiveTake(req, driver: driver, emit: emit)
        try take.start()
    } catch let e as EngineError {
        emit(.error(code: e.code, message: e.message))
        return exitError
    } catch {
        emit(.error(code: "engine", message: error.localizedDescription))
        return exitError
    }

    // Control lines are applied one at a time, never concurrently with stop.
    let control = DispatchQueue(label: "sb-live-control")
    let reader = Thread {
        while let line = readLine() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { continue }
            do {
                switch try parseControlLine(trimmed) {
                case .stop: SBRequestCancel()
                case .setMix(let mix): control.async { take.apply(mix) }
                }
            } catch {
                emit(.warning(error.localizedDescription))
            }
        }
    }
    reader.start()

    var deviceLost = false
    while !SBCancelRequested() && getppid() == parent {
        if driver.ended {
            deviceLost = req.inputFile == nil
            break
        }
        usleep(liveLoopMicros)
    }
    if deviceLost {
        emit(.warning("\(driver.deviceName) stopped delivering audio (disconnected?) — the take was saved up to that point; reconnect it and record again."))
    }
    let stopped = control.sync { take.stop() }
    emit(.stopped(stopped))
    return 0
}

func run() -> Int32 {
    let command: Command
    do {
        command = try parseCommandLine(Array(CommandLine.arguments.dropFirst()))
    } catch {
        emit(.error(code: "usage", message: error.localizedDescription))
        return exitUsage
    }
    switch command {
    case .listPlugins:
        emit(.plugins(listPlugins()))
        return 0
    case .live(let req):
        return runLive(req)
    case .render(let req):
        SBInstallCancelHandlers()
        // Re-parented to launchd means Sound Buddy quit or crashed: stop
        // rather than finish a render nobody is waiting for.
        let parent = getppid()
        let started = Date()
        let inputs = RenderInputs(sessionDir: URL(fileURLWithPath: req.sessionDir), mixURL: URL(fileURLWithPath: req.mixPath),
                                  outDir: URL(fileURLWithPath: req.outDir), tailSeconds: req.tailSeconds, inProcess: req.inProcess)
        do {
            switch try renderMix(inputs, emit: emit, shouldCancel: { SBCancelRequested() || getppid() != parent }) {
            case .done(let files):
                emit(.done(outputs: files, seconds: Date().timeIntervalSince(started)))
                return 0
            case .cancelled:
                emit(.cancelled)
                return exitCancelled
            }
        } catch let e as EngineError {
            emit(.error(code: e.code, message: e.message))
            return exitError
        } catch {
            emit(.error(code: "engine", message: error.localizedDescription))
            return exitError
        }
    }
}

exit(run())
