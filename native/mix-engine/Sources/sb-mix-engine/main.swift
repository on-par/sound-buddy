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

func emit(_ e: EngineEvent) {
    FileHandle.standardOutput.write(Data((encodeEvent(e) + "\n").utf8))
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
