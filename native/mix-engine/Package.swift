// swift-tools-version:5.9
// Sound Buddy native mix engine (ADR-0171, #1936).
// SPDX-License-Identifier: MIT — outside app/, so MIT per the root LICENSE.
import PackageDescription

let package = Package(
    name: "sb-mix-engine",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "sb-mix-engine", targets: ["sb-mix-engine"]),
    ],
    targets: [
        // Pure: mix.json + session.json -> node/connection plan. No AVFoundation.
        .target(name: "MixPlan"),
        // Signal-safe cancel flag + NSException catcher (AVAudioEngine raises
        // Objective-C exceptions that Swift cannot catch).
        .target(name: "SBObjCSupport"),
        // AVFoundation wiring: AU catalog, graph builder, offline renderer.
        .target(name: "MixEngineCore", dependencies: ["MixPlan", "SBObjCSupport"]),
        .executableTarget(name: "sb-mix-engine", dependencies: ["MixEngineCore", "MixPlan", "SBObjCSupport"]),
        .testTarget(name: "MixPlanTests", dependencies: ["MixPlan"]),
        .testTarget(name: "MixEngineCoreTests", dependencies: ["MixEngineCore", "MixPlan", "SBObjCSupport"]),
    ]
)
