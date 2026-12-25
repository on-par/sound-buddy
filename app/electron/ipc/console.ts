// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The thin IPC surface for #884/#977/#978/#886: wires #876's discoverConsoles,
// #877's fetchConsoleIdentity, #977's live channel-state poll, #883's meter
// subscription, and #877's /status heartbeat to the renderer.
// start/stop-console-live-state start and stop the channel poll, the meter
// subscription, and the heartbeat together, folding heartbeat results and
// meter-subscription liveness events through console-link.ts's
// reduceConsoleLink into one derived link state pushed on the same channel
// (#886). All four channels are reads — see the #884 ADR and this PR's ADR
// (console IPC surface is read-only by construction, pinned by
// console-read-only-gate.test.ts). Consent (ADR-0006/ADR-0013) is asserted
// inside the delegated modules via assertConsoleNetworkConsent; main
// revalidates a manually-entered IP before ever touching the network because
// the renderer is never trusted (threat-model.test.ts discipline).

import { app, ipcMain } from 'electron';
import { createSocket } from 'dgram';
import * as fs from 'fs';
import * as path from 'path';
import { log, logWarn } from '../logger';
import { getSettings } from '../settings';
import { resolveAppFeatureFlags, type FeatureFlags } from '../feature-flags';
import { discoverConsoles } from './console-discovery';
import type { ConsoleDiscoverySocket } from './console-discovery';
import { INVALID_CONSOLE_IP_ERROR, isValidConsoleIp } from './console-ip';
import { createSharedConsoleSocket, type SharedConsoleSocket } from './console-shared-socket';
import { fetchConsoleIdentity, startConsoleHeartbeat } from './console-connection';
import { startChannelStateSubscription, type ChannelStateSubscriptionHandle } from './console-channel-state';
import { startMeterSubscription, type MeterSubscriptionHandle } from './console-meters';
import { captureSceneToFile } from './console-scene-capture';
import { readCardChannelMap } from './console-card-map';
import { createManualEqTracker, advanceManualEqTracker, type ManualEqTracker } from './console-eq-signals';
import { recordTelemetryEvent } from '../telemetry';
import { reduceConsoleLink, INITIAL_CONSOLE_LINK_STATE, type ConsoleLinkState, type ConsoleLinkInput } from './console-link';
import { publishConsoleLiveTap } from './console-live-tap';
import type {
  ScanConsolesResult,
  FetchConsoleIdentityResult,
  StartConsoleLiveStateResult,
  StartConsoleSceneCaptureResult,
  ReadConsoleCardMapResult,
  OperationResult,
  AppSettings,
} from './api';

export { INVALID_CONSOLE_IP_ERROR, isValidConsoleIp };

export const SCAN_CONSOLES_FAILED_ERROR =
  "Couldn't scan for a console. Check this Mac is on the same network as the console, then try again.";
export const SCENE_CAPTURE_BUSY_ERROR = 'A console scene capture is already running.';
export const SCENE_CAPTURE_CANCELLED_ERROR = 'Scene capture cancelled. Nothing was saved.';

// The console streams /meters at ~20 Hz unthrottled. Frames land in
// consoleStore (discrete React state), so throttle at the source instead of
// re-rendering the channel list at animation rate — see this PR's ADR and
// ADR-0005. #883's grammar: frame interval = 50ms x time factor.
export const CONSOLE_METER_TIME_FACTOR = 4; // 200ms frames (5 Hz)

/** Whether the live-state poll also reads the slow tier (strip detail: trim,
 *  HPF, gate, PEQ, sends, and the bus/main surfaces) the Mixer inspector
 *  shows. It follows the Mixer tab gate: the SOUND_BUDDY_FEATURES `mixer` flag
 *  (default off) AND the persisted mixerTabEnabled setting, read with the
 *  renderer's default-on rule (simple-mode.ts isMixerTabEnabled). With the
 *  flag off the tab cannot show, so the slow tier is never polled. */
export function shouldReadMixerDetail(flags: FeatureFlags, settings: Partial<Pick<AppSettings, 'mixerTabEnabled'>>): boolean {
  return flags.mixer && settings.mixerTabEnabled !== false;
}

function actionableError(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

// A second start-console-live-state replaces the first handle instead of
// stacking a second poll loop; module-level so both handlers can reach it.
let liveStateHandle: ChannelStateSubscriptionHandle | null = null;
let meterHandle: MeterSubscriptionHandle | null = null;
let querySocket: SharedConsoleSocket | null = null;
let heartbeatStop: (() => void) | null = null;
let linkState: ConsoleLinkState = INITIAL_CONSOLE_LINK_STATE;
let sceneCaptureAbort: AbortController | null = null;
// Manual EQ-change usage signal (v0.9.18): diffs successive PEQ readbacks.
// Reset per live-state subscription so connecting or reconnecting to a desk is
// never counted as an EQ change.
let manualEqTracker: ManualEqTracker = createManualEqTracker();

function stopLiveStateSubscription(): void {
  const watchWasRunning = liveStateHandle !== null;
  liveStateHandle?.stop();
  liveStateHandle = null;
  meterHandle?.stop();
  meterHandle = null;
  heartbeatStop?.();
  heartbeatStop = null;
  querySocket?.close();
  querySocket = null;
  linkState = INITIAL_CONSOLE_LINK_STATE;
  // A tap listener must not keep trusting a watch that has ended, even one that
  // stopped before its first link change.
  if (watchWasRunning) publishConsoleLiveTap({ type: 'link', ip: null, link: linkState });
}

export function registerConsoleHandlers(): void {
  ipcMain.handle('scan-consoles', async (): Promise<ScanConsolesResult> => {
    try {
      const consoles = await discoverConsoles({ log }, getSettings());
      return { success: true, consoles };
    } catch (err) {
      const error = actionableError(
        err,
        SCAN_CONSOLES_FAILED_ERROR
      );
      logWarn(`scan-consoles failed: ${error}`);
      return { success: false, error };
    }
  });

  ipcMain.handle('fetch-console-identity', async (_e, ip: unknown): Promise<FetchConsoleIdentityResult> => {
    if (!isValidConsoleIp(ip)) {
      return {
        success: false,
        error: INVALID_CONSOLE_IP_ERROR,
      };
    }
    try {
      const identity = await fetchConsoleIdentity({ log }, getSettings(), ip);
      return { success: true, identity };
    } catch (err) {
      const error = actionableError(
        err,
        "Couldn't read the console's identity. Check the IP is correct and the console is powered on and reachable on the network."
      );
      logWarn(`fetch-console-identity failed: ${error}`);
      return { success: false, error };
    }
  });

  // #1942: a one-shot /node read of the routing, strip names and output
  // sources, resolved in @sound-buddy/console to what each card channel
  // carries. Read-only; consent is asserted inside readCardChannelMap.
  ipcMain.handle('read-console-card-map', async (_e, ip: unknown): Promise<ReadConsoleCardMapResult> => {
    if (!isValidConsoleIp(ip)) {
      return {
        success: false,
        error: 'Enter the console IP as four numbers separated by dots, for example 192.168.1.50.',
      };
    }
    try {
      const channels = await readCardChannelMap({ log }, getSettings(), ip);
      return { success: true, channels };
    } catch (err) {
      const error = actionableError(
        err,
        "Couldn't read the console's routing. Check the console is powered on and reachable on the network, then try again."
      );
      logWarn(`read-console-card-map failed: ${error}`);
      return { success: false, error };
    }
  });

  ipcMain.handle('start-console-live-state', async (event, ip: unknown): Promise<StartConsoleLiveStateResult> => {
    if (!isValidConsoleIp(ip)) {
      return {
        success: false,
        error: INVALID_CONSOLE_IP_ERROR,
      };
    }
    stopLiveStateSubscription(); // a second start replaces the first, never stacks
    manualEqTracker = createManualEqTracker();
    const wc = event.sender;
    try {
      const pushLink = (input: ConsoleLinkInput) => {
        const next = reduceConsoleLink(linkState, input);
        if (next === linkState) return; // edge-triggered: no push when nothing changed
        linkState = next;
        if (!wc.isDestroyed()) wc.send('console-live-state', { link: next });
        publishConsoleLiveTap({ type: 'link', ip, link: next });
      };
      const settings = getSettings();
      // The poll and the heartbeat share one socket, so the console sees one
      // steady client instead of a new one per query (ADR-0175). Meters keep
      // their own subscription socket (ADR-0069).
      querySocket = createSharedConsoleSocket({ log }, ip);
      const queryDeps = { log, createSocket: querySocket.createSocket };
      liveStateHandle = startChannelStateSubscription(
        queryDeps,
        settings,
        ip,
        (channels, readAt) => {
          if (!wc.isDestroyed()) wc.send('console-live-state', { channels, readAt });
          publishConsoleLiveTap({ type: 'channels', ip, channels, readAt });
        },
        (error) => {
          if (!wc.isDestroyed()) wc.send('console-live-state', { error });
        },
        shouldReadMixerDetail(resolveAppFeatureFlags(process.env, settings), settings)
          ? {
              onSlowTier: ({ stripDetail, surfaces }) => {
                // Read-only: only the band name of a PEQ gain move leaves
                // (telemetry.ts revalidates it and applies the opt-out).
                const step = advanceManualEqTracker(manualEqTracker, stripDetail, Date.now());
                manualEqTracker = step.state;
                for (const band of step.bands) recordTelemetryEvent('eq_change', { props: { band, source: 'manual' } });
                if (wc.isDestroyed()) return;
                wc.send('console-live-state', { stripDetail });
                wc.send('console-live-state', { surfaces });
              },
            }
          : {}
      );
      meterHandle = startMeterSubscription(
        { log },
        getSettings(),
        ip,
        (snapshot) => {
          pushLink({ type: 'meter-frame' });
          if (!wc.isDestroyed()) {
            wc.send('console-live-state', {
              meters: {
                inputs: snapshot.inputs,
                gateGainReduction: snapshot.gateGainReduction,
                dynamicsGainReduction: snapshot.dynamicsGainReduction,
              },
            });
          }
          publishConsoleLiveTap({ type: 'meters', ip, meters: snapshot });
        },
        // #886: liveness events are surfaced via pushLink (metersDegraded) as
        // well as logged — the channel poll keeps running either way.
        (event) => {
          log(`console-live-state: meter subscription ${event.type} for ${ip}`);
          pushLink({ type: 'subscription', event });
        },
        { timeFactor: CONSOLE_METER_TIME_FACTOR }
      );
      // Each heartbeat poll is queryConsole with the default 350ms timeout and
      // 3 retries (<=1.4s), fired on a fixed 5s interval — no backoff growth,
      // no unbounded loop (#886 acceptance criterion). Started last, inside
      // this try, so a thrown consent error is handled by the existing catch.
      heartbeatStop = startConsoleHeartbeat(queryDeps, getSettings(), ip, (status) => pushLink({ type: 'heartbeat', status }));
      return { success: true };
    } catch (err) {
      stopLiveStateSubscription();
      const error = actionableError(
        err,
        "Couldn't start watching the console's channel state. Check the IP is correct and the console is powered on and reachable on the network."
      );
      logWarn(`start-console-live-state failed: ${error}`);
      return { success: false, error };
    }
  });

  ipcMain.handle('stop-console-live-state', async (): Promise<OperationResult> => {
    stopLiveStateSubscription();
    return { success: true };
  });

  ipcMain.handle('start-console-scene-capture', async (event, ip: unknown): Promise<StartConsoleSceneCaptureResult> => {
    if (!isValidConsoleIp(ip)) {
      return {
        success: false,
        error: INVALID_CONSOLE_IP_ERROR,
      };
    }
    if (sceneCaptureAbort) {
      return { success: false, error: SCENE_CAPTURE_BUSY_ERROR };
    }

    const wc = event.sender;
    const capturesDir = path.join(app.getPath('userData'), 'console-captures');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(capturesDir, `console-capture-${stamp}.local.scn`);
    sceneCaptureAbort = new AbortController();
    try {
      await fs.promises.mkdir(capturesDir, { recursive: true });
      await captureSceneToFile(
        {
          createSocket: () => createSocket('udp4') as unknown as ConsoleDiscoverySocket,
          log,
          writeFile: (target, contents) => fs.promises.writeFile(target, contents, 'utf8'),
        },
        getSettings(),
        ip,
        filePath,
        {
          name: `Sound Buddy capture ${new Date().toISOString()}`,
          note: 'local read-only capture; scrub channel labels before exporting or sharing',
          signal: sceneCaptureAbort.signal,
          onProgress: (done, total) => {
            if (!wc.isDestroyed()) wc.send('console-scene-capture-progress', { done, total });
          },
        }
      );
      return { success: true, filePath };
    } catch (err) {
      const cancelled = sceneCaptureAbort?.signal.aborted === true;
      const error = cancelled
        ? SCENE_CAPTURE_CANCELLED_ERROR
        : actionableError(
            err,
            "Couldn't capture the console scene. Check the console is powered on and reachable, then try again."
          );
      logWarn(`start-console-scene-capture failed: ${error}`);
      return { success: false, cancelled, error };
    } finally {
      sceneCaptureAbort = null;
    }
  });

  ipcMain.handle('cancel-console-scene-capture', async (): Promise<OperationResult> => {
    sceneCaptureAbort?.abort();
    return { success: true };
  });
}
