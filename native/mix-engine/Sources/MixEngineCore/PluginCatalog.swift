// SPDX-License-Identifier: MIT
// Audio Unit discovery and loading. Effects (aufx) and music effects (aumf)
// only — instruments and generators are not mixer inserts.
import AVFoundation
import AudioToolbox
import MixPlan
import SBObjCSupport

public struct EngineError: Error, LocalizedError, Equatable {
    public let code: String
    public let message: String
    public init(code: String, message: String) { self.code = code; self.message = message }
    public var errorDescription: String? { message }
}

let insertComponentTypes: [OSType] = [kAudioUnitType_Effect, kAudioUnitType_MusicEffect]

func componentDescription(_ id: AUComponentId) -> AudioComponentDescription {
    AudioComponentDescription(componentType: fourCC(id.type), componentSubType: fourCC(id.subtype),
                              componentManufacturer: fourCC(id.manufacturer), componentFlags: 0, componentFlagsMask: 0)
}

func componentIdString(_ d: AudioComponentDescription) -> String {
    "\(fourCCString(d.componentType)):\(fourCCString(d.componentSubType)):\(fourCCString(d.componentManufacturer))"
}

/// Every installed AU effect, sorted by manufacturer then name.
public func listPlugins(manager: AVAudioUnitComponentManager = .shared()) -> [PluginInfo] {
    insertComponentTypes
        .flatMap { type in
            manager.components(matching: AudioComponentDescription(componentType: type, componentSubType: 0,
                                                                   componentManufacturer: 0, componentFlags: 0,
                                                                   componentFlagsMask: 0))
        }
        .map { PluginInfo(componentId: componentIdString($0.audioComponentDescription), name: $0.name,
                          manufacturer: $0.manufacturerName, hasCustomView: $0.hasCustomView) }
        .sorted { ($0.manufacturer, $0.name, $0.componentId) < ($1.manufacturer, $1.name, $1.componentId) }
}

func installedComponent(_ id: AUComponentId, manager: AVAudioUnitComponentManager = .shared()) -> AVAudioUnitComponent? {
    manager.components(matching: componentDescription(id)).first
}

/// Whether the AU can run 1-in/1-out. Unknown components answer true; the
/// missing-plugin error is raised when the graph is built.
public func insertSupportsMono(_ componentId: String) -> Bool {
    guard let id = AUComponentId(parse: componentId), let c = installedComponent(id) else { return true }
    return c.supportsNumberInputChannels(1, outputChannels: 1)
}

/// base64 ClassInfo plist -> the dictionary AUAudioUnit.fullState takes.
public func decodePluginState(_ base64: String) -> [String: Any]? {
    guard let data = Data(base64Encoded: base64),
          let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any]
    else { return nil }
    return plist
}

/// fullState -> base64 ClassInfo plist (what mix.json stores).
public func encodePluginState(_ state: [String: Any]) throws -> String {
    try PropertyListSerialization.data(fromPropertyList: state, format: .binary, options: 0).base64EncodedString()
}

/// Loads one insert, restores its state and bypass. Out-of-process by
/// default so a crashing third-party plugin takes down only its host
/// service (and at worst this helper), never Sound Buddy itself.
func loadInsert(_ spec: InsertSpec, inProcess: Bool) throws -> AVAudioUnit {
    let label = "\(spec.owner) insert \"\(spec.name)\""
    guard installedComponent(spec.componentId) != nil else {
        throw EngineError(code: "plugin-missing",
                          message: "\(label) needs the Audio Unit \(spec.componentId.string), which is not installed on this Mac — install the plugin or remove the insert.")
    }
    let unit: AVAudioUnit
    do {
        unit = try instantiateAudioUnit(componentDescription(spec.componentId), options: inProcess ? [] : .loadOutOfProcess)
    } catch {
        throw EngineError(code: "plugin-failed",
                          message: "\(label) failed to load (\(error.localizedDescription)) — update or reinstall the plugin, or remove the insert.")
    }
    if let state = spec.state {
        guard let dict = decodePluginState(state) else {
            throw EngineError(code: "plugin-state",
                              message: "\(label) has saved settings that could not be read — reset the plugin and re-save the mix.")
        }
        do {
            try tryObjC { unit.auAudioUnit.fullState = dict }
        } catch {
            throw EngineError(code: "plugin-state",
                              message: "\(label) rejected its saved settings (\(error.localizedDescription)) — reset the plugin and re-save the mix.")
        }
    }
    unit.auAudioUnit.shouldBypassEffect = spec.bypass
    return unit
}

/// Runs `block`, rethrowing an Objective-C exception as a Swift error.
func tryObjC(_ block: () -> Void) throws {
    var err: NSError?
    if !SBTryObjC(block, &err) {
        throw err ?? EngineError(code: "engine", message: "Core Audio raised an unknown exception.")
    }
}
