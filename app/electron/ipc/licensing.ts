// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Licensing domain (#225 split of the former monolithic ipc.ts): the thin IPC
// wrappers over electron/license.ts's offline verification. The get/activate/
// remove handlers stay fully offline; refresh-license (#117) makes the app's
// one scoped network call — only when a subscription key is within 7 days of
// expiry or already in grace, sending nothing but the already-signed key.
// activate-license also queues the allowlisted `license_activated` usage
// signal (TL-9: plan only), which telemetry.ts sends only when usage signals
// are on.

import { ipcMain } from 'electron';
import {
  getLicenseState,
  activateLicense,
  removeLicense,
  licenseActivatedPlan,
  getStoredKey,
  type LicenseState,
} from '../license';
import { maybeRefreshLicense } from '../license-refresh';
import { recordTelemetryEvent } from '../telemetry';

/**
 * Activate a pasted key and, when a different key was saved, record
 * `license_activated` with its plan only (TL-9): no email, key, jti or hash
 * leaves the Mac. Pasting the stored key again records nothing.
 */
function activateAndRecord(key: string): LicenseState {
  const before = getStoredKey();
  const state = activateLicense(key);
  const plan = licenseActivatedPlan(state);
  if (plan && getStoredKey() !== before) recordTelemetryEvent('license_activated', { props: { plan } });
  return state;
}

export function registerLicensingHandlers(): void {
  // License (#54) — offline validation only; none of these touch the network.
  // get-license re-verifies the stored key on every call, so expiry/grace roll
  // over naturally without a restart.
  ipcMain.handle('get-license', () => getLicenseState());
  ipcMain.handle('activate-license', (_event, key: string) => activateAndRecord(String(key ?? '')));
  ipcMain.handle('remove-license', () => removeLicense());
  // Manual "Refresh license" button (#117) — forces the check regardless of
  // the expiry window; the automatic launch/paywall triggers call
  // maybeRefreshLicense() unforced from license-refresh.ts / index.html.
  ipcMain.handle('refresh-license', () => maybeRefreshLicense({ force: true }));
}
