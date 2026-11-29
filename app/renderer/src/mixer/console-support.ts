// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Which digital-mixer models the Mixer tab can read (#1843). The Mixer is a
// digital-mixer channel view, not an X32-only feature; X32/M32 is simply the
// first (and today only) family with a read path (packages/console's OSC
// core). Discovery reports whatever model the console names itself, and the
// Mixer uses this table to tell a supported console from one it cannot read
// yet, so it never pretends an unknown model is an X32. Adding a family means
// adding a read path first, then a row here.

export interface ConsoleFamily {
  readonly id: string;
  /** Short human label used in "supported today" copy. */
  readonly label: string;
  /** Matched against the model string the console reports (/info, /xinfo). */
  readonly modelPattern: RegExp;
}

export const SUPPORTED_CONSOLE_FAMILIES: readonly ConsoleFamily[] = [
  // X32, X32C, X32RACK, X32P, X32CORE, M32, M32R, M32C all speak the same OSC
  // dialect the read path implements.
  { id: 'x32-m32', label: 'X32 / M32', modelPattern: /^(X32|M32)/i },
];

export function consoleFamilyFor(model: string): ConsoleFamily | null {
  const trimmed = model.trim();
  if (trimmed === '') return null;
  return SUPPORTED_CONSOLE_FAMILIES.find((f) => f.modelPattern.test(trimmed)) ?? null;
}

export function isSupportedConsoleModel(model: string): boolean {
  return consoleFamilyFor(model) !== null;
}

export function supportedConsolesLabel(): string {
  return SUPPORTED_CONSOLE_FAMILIES.map((f) => f.label).join(', ');
}
