// Virtual Soundcheck DSP: pure, deterministic functions only. No model call,
// no randomness, no I/O. Electron main loads this barrel from
// dist-cjs/soundcheck through loadEngineSoundcheck.
export * from "./types.js";
export * from "./system-response.js";
export * from "./eq.js";
export * from "./eq-targets.js";
export * from "./compare.js";
export * from "./dynamics.js";
export * from "./gate.js";
export * from "./balance.js";
export * from "./fx-sends.js";
export * from "./roles.js";
