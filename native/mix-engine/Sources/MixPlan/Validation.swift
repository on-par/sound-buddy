// SPDX-License-Identifier: MIT
// Port of validateSessionMix (packages/shared/src/mix-model.ts). The messages
// are copied verbatim so the app shows the same text whichever side caught
// the problem; numbers are printed the way JavaScript prints them.
import Foundation

/// Formats a number the way JavaScript's Number#toString does for the values
/// a mix can hold (integers print without ".0").
public func jsNumber(_ d: Double) -> String {
    if d.isNaN { return "NaN" }
    if d.rounded() == d, abs(d) < 1e15 { return String(Int64(d)) }
    return String(d)
}

private func gainInRange(_ db: Double) -> Bool {
    !db.isNaN && db >= minGainDb && db <= maxGainDb
}

private func isDeviceChannels(_ v: [Int]) -> Bool {
    (1...maxOutputWidth).contains(v.count) && v.allSatisfy { $0 >= 0 }
}

private func validateInserts(_ owner: String, _ inserts: [MixInsert], _ errs: inout [String]) {
    for (i, ins) in inserts.enumerated() {
        if ins.kind != "au" {
            errs.append("\(owner) insert \(i + 1) kind must be \"au\".")
        } else if AUComponentId(parse: ins.componentId) == nil {
            errs.append("\(owner) insert \"\(ins.name)\" has an invalid Audio Unit id \"\(ins.componentId)\" — expected type:subtype:manufacturer.")
        }
    }
}

/// Returns actionable error strings; empty means the mix is valid for `session`.
public func validateSessionMix(_ m: SessionMix, _ session: SessionManifest) -> [String] {
    guard m.version == mixModelVersion else {
        return ["mix.json must be an object with \"version\": \(mixModelVersion) — re-save the mix from the Session tab."]
    }
    var errs: [String] = []
    var buses: [String: MixBus] = [:]
    let lo = jsNumber(minGainDb), hi = jsNumber(maxGainDb)
    for bus in m.buses {
        if bus.id == mainBusId {
            errs.append("Bus id \"\(mainBusId)\" is reserved for the main mix — rename the bus.")
        } else if buses[bus.id] != nil {
            errs.append("Bus id \"\(bus.id)\" is used twice — rename one of them.")
        }
        buses[bus.id] = bus
        if !gainInRange(bus.gainDb) {
            errs.append("Bus \"\(bus.id)\" gain \(jsNumber(bus.gainDb)) dB is outside \(lo)…\(hi) dB — pull the fader into range.")
        }
        if case .device(let ch) = bus.output, !isDeviceChannels(ch) {
            errs.append("Bus \"\(bus.id)\" output must be \"main\" or a list of 1–\(maxOutputWidth) device channels (0-based).")
        }
        validateInserts("Bus \"\(bus.id)\"", bus.inserts, &errs)
    }

    let known = Set(session.tracks.map(\.id))
    let stripIds = Set(m.tracks.map(\.trackId))
    for t in session.tracks where !stripIds.contains(t.id) {
        errs.append("Track \"\(t.id)\" has no mixer strip — add it or re-save the mix.")
    }
    for s in m.tracks {
        let who = "Track \"\(s.trackId)\""
        guard known.contains(s.trackId) else {
            errs.append("Mixer strip \"\(s.trackId)\" does not match any track in the session — remove it.")
            continue
        }
        if !gainInRange(s.gainDb) {
            errs.append("\(who) gain \(jsNumber(s.gainDb)) dB is outside \(lo)…\(hi) dB — pull the fader into range.")
        }
        if s.pan.isNaN || s.pan < -1 || s.pan > 1 {
            errs.append("\(who) pan \(jsNumber(s.pan)) is outside -1…1 — re-centre the pan.")
        }
        if s.destination != mainBusId {
            if let dest = buses[s.destination] {
                if dest.kind == .aux {
                    errs.append("\(who) feeds \"\(s.destination)\", an aux bus — tracks feed Main or a group; reach an aux with a send.")
                }
            } else {
                errs.append("\(who) feeds bus \"\(s.destination)\", which does not exist — pick Main or a group.")
            }
        }
        for send in s.sends {
            if let target = buses[send.busId] {
                if target.kind == .group {
                    errs.append("\(who) sends to \"\(send.busId)\", a group — sends go to aux buses only.")
                }
            } else {
                errs.append("\(who) sends to bus \"\(send.busId)\", which does not exist — remove the send.")
            }
            if !gainInRange(send.levelDb) {
                errs.append("\(who) send to \"\(send.busId)\" level \(jsNumber(send.levelDb)) dB is outside \(lo)…\(hi) dB.")
            }
        }
        if let d = s.directOut, !isDeviceChannels(d) {
            errs.append("\(who) direct out must be 1–\(maxOutputWidth) device channels (0-based).")
        }
        validateInserts(who, s.inserts, &errs)
    }
    if !isDeviceChannels(m.main.output) {
        errs.append("Main output must be 1–\(maxOutputWidth) device channels (0-based).")
    }
    return errs
}
