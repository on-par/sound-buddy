// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Console scan/identity state (#884): a createXStore(deps) factory mirroring
// sceneDiffStore.ts's shape — the same `create<T>()` + requestId staleness
// guard style. Every network action gates on
// useConsoleNetworkConsentStore's requestConsent() (Tier 2 / ADR-0006) before
// ever calling the bridge; a decline leaves the store idle with an
// actionable message and sends nothing.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { getSoundBuddy } from '../useElectron';
import type {
  ConsoleApi,
  ConsoleIdentityDto,
  ConsoleChannelStateDto,
  ConsoleLinkStateDto,
  ConsoleStripDetailDto,
  ConsoleSurfacesDto,
  SceneDiffDto,
  AnalysisApi,
} from '../../../electron/ipc/api';
import { INVALID_CONSOLE_IP_ERROR, isValidConsoleIp } from '../../../electron/ipc/console-ip';
import { errorCode } from '../input-level';
import { useConsoleNetworkConsentStore } from './consoleNetworkConsentStore';

export type ConsoleScanStatus = 'idle' | 'scanning' | 'done' | 'error';
export type ConsoleIdentityStatus = 'idle' | 'loading' | 'loaded' | 'error';
export type ConsoleIdentitySource = 'scan' | 'manual';
export type ConsoleLiveStateStatus = 'idle' | 'starting' | 'watching' | 'error';
export type ConsoleCaptureStatus = 'idle' | 'capturing' | 'done' | 'cancelled' | 'error';
export type ConsoleSceneDiffStatus = 'idle' | 'diffing' | 'done' | 'error';

export const SCAN_FAILED_MESSAGE =
  "Couldn't scan for a console. Check this Mac is on the same network as the console, then try again.";
export const CONSENT_DECLINED_MESSAGE =
  'Console access is off. Choose "Allow read-only access" when Sound Buddy asks, then scan again.';
export const NO_CONSOLE_SELECTED_MESSAGE =
  'Choose a console from the scan results, or enter its IP, before watching channel state.';
export const LIVE_STATE_FAILED_MESSAGE =
  "Couldn't watch the console's channel state. Check the console is powered on and reachable on the network, then try again.";
export const CAPTURE_FAILED_MESSAGE =
  "Couldn't capture the console scene. Check the console is powered on and reachable, then try again.";
export const CAPTURE_LOCAL_ONLY_MESSAGE =
  'Scene captures are saved locally on this Mac. Nothing is uploaded or shared; scrub channel labels before exporting.';
export const SCENE_DIFF_FAILED_MESSAGE =
  "Couldn't compare those scene captures. Check both files still exist, then try again.";

/** The one literal for "no signal yet" link state (#886) — shared by
 *  INITIAL_STATE and every reset below so there is exactly one copy. */
export const INITIAL_CONSOLE_LINK: ConsoleLinkStateDto = { status: 'unknown', metersDegraded: false };

export interface ConsoleState {
  scanStatus: ConsoleScanStatus;
  found: ConsoleIdentityDto[];
  scanError: string | null;
  selectedIp: string | null;
  identity: ConsoleIdentityDto | null;
  identitySource: ConsoleIdentitySource | null;
  identityStatus: ConsoleIdentityStatus;
  identityError: string | null;
  manualIp: string;
  /** Why the typed manual IP was refused. Separate from identityError so a typo
   *  never disturbs the console already in use. */
  manualIpError: string | null;
  liveChannels: ConsoleChannelStateDto[];
  liveStateStatus: ConsoleLiveStateStatus;
  liveStateError: string | null;
  /** Meter input levels, linear 0..1, index 0 = channel 1 (#978). Independent
   *  of liveChannels — cleared everywhere liveChannels is cleared. */
  liveMeters: number[];
  liveGateGainReduction: number[];
  liveDynamicsGainReduction: number[];
  liveChannelsReadAt: number | null;
  liveStripDetail: ConsoleStripDetailDto[];
  liveSurfaces: ConsoleSurfacesDto | null;
  /** Console link health (#886) — reachability + meter-subscription liveness.
   *  Independent of liveStateStatus: a healthy watch session can still show
   *  an offline console or degraded meters mid-session. */
  link: ConsoleLinkStateDto;
  captureStatus: ConsoleCaptureStatus;
  captureDone: number;
  captureTotal: number;
  captureFilePath: string | null;
  captureError: string | null;
  captureHistory: string[];
  sceneDiffStatus: ConsoleSceneDiffStatus;
  sceneDiff: SceneDiffDto | null;
  sceneDiffNameA: string | null;
  sceneDiffNameB: string | null;
  sceneDiffError: string | null;
  scan(): Promise<void>;
  selectConsole(ip: string): Promise<void>;
  setManualIp(value: string): void;
  submitManualIp(): Promise<void>;
  startLiveState(): Promise<void>;
  stopLiveState(): Promise<void>;
  /** Stop watching (if watching) and forget the selected console, keeping the
   *  scan results. #1843: Mixer's "Choose another console" path. */
  disconnect(): Promise<void>;
  startSceneCapture(): Promise<void>;
  cancelSceneCapture(): Promise<void>;
  compareLastSceneCaptures(): Promise<void>;
}

const CLEARED_LIVE_READS = {
  liveChannels: [] as ConsoleChannelStateDto[],
  liveMeters: [] as number[],
  liveGateGainReduction: [] as number[],
  liveDynamicsGainReduction: [] as number[],
  liveChannelsReadAt: null as number | null,
  liveStripDetail: [] as ConsoleStripDetailDto[],
  liveSurfaces: null as ConsoleSurfacesDto | null,
};

const INITIAL_STATE = {
  scanStatus: 'idle' as ConsoleScanStatus,
  found: [] as ConsoleIdentityDto[],
  scanError: null as string | null,
  selectedIp: null as string | null,
  identity: null as ConsoleIdentityDto | null,
  identitySource: null as ConsoleIdentitySource | null,
  identityStatus: 'idle' as ConsoleIdentityStatus,
  identityError: null as string | null,
  manualIp: '',
  manualIpError: null as string | null,
  ...CLEARED_LIVE_READS,
  liveStateStatus: 'idle' as ConsoleLiveStateStatus,
  liveStateError: null as string | null,
  link: INITIAL_CONSOLE_LINK,
  captureStatus: 'idle' as ConsoleCaptureStatus,
  captureDone: 0,
  captureTotal: 0,
  captureFilePath: null as string | null,
  captureError: null as string | null,
  captureHistory: [] as string[],
  sceneDiffStatus: 'idle' as ConsoleSceneDiffStatus,
  sceneDiff: null as SceneDiffDto | null,
  sceneDiffNameA: null as string | null,
  sceneDiffNameB: null as string | null,
  sceneDiffError: null as string | null,
};

function warnFailure(action: string, err: unknown): void {
  console.warn('console-store', { action, code: errorCode(err) });
}

async function leaveConsole(
  ip: string,
  get: () => ConsoleState,
  set: (partial: Partial<ConsoleState>) => void
): Promise<void> {
  if (ip === get().selectedIp) return;
  const status = get().liveStateStatus;
  if (status === 'watching' || status === 'starting') {
    await get().stopLiveState();
    if (get().liveStateStatus === 'error') return;
  }
  set({ liveStateStatus: 'idle', liveStateError: null, ...CLEARED_LIVE_READS, link: INITIAL_CONSOLE_LINK });
}

export function createConsoleStore(
  getApi: () => ConsoleApi & Pick<AnalysisApi, 'diffScenes'>,
  requestConsent: () => Promise<boolean>
): UseBoundStore<StoreApi<ConsoleState>> {
  // Bumped on every scan/selectConsole/submitManualIp call so an in-flight
  // reply can tell it's been superseded (e.g. two scans in quick succession)
  // and skip applying its now-stale result — private closure plumbing, not
  // store state, mirroring sceneDiffStore.ts's requestId guard.
  let scanRequestId = 0;
  let identityRequestId = 0;
  // Bound once, on the first startLiveState call — a second start must not
  // register a second onConsoleLiveState listener (it would double-apply
  // every future snapshot).
  let liveStateBound = false;
  let captureProgressBound = false;

  return create<ConsoleState>()((set, get) => ({
    ...INITIAL_STATE,

    async scan() {
      if (!(await requestConsent())) {
        set({ scanStatus: 'idle', scanError: CONSENT_DECLINED_MESSAGE });
        return;
      }

      const myRequestId = (scanRequestId += 1);
      set({ scanStatus: 'scanning', scanError: null });
      try {
        const result = await getApi().scanConsoles();
        if (myRequestId !== scanRequestId) return;
        if (result.success) {
          set({ scanStatus: 'done', found: result.consoles, scanError: null });
        } else {
          set({ scanStatus: 'error', scanError: result.error, found: [] });
        }
      } catch (err) {
        warnFailure('scan', err);
        if (myRequestId !== scanRequestId) return;
        set({
          scanStatus: 'error',
          scanError: SCAN_FAILED_MESSAGE,
          found: [],
        });
      }
    },

    async selectConsole(ip) {
      if (!(await requestConsent())) {
        set({ identityStatus: 'error', identityError: CONSENT_DECLINED_MESSAGE, identity: null });
        return;
      }

      await leaveConsole(ip, get, set);
      const myRequestId = (identityRequestId += 1);
      set({ selectedIp: ip, identityStatus: 'loading', identitySource: 'scan', identityError: null });
      try {
        const result = await getApi().fetchConsoleIdentity(ip);
        if (myRequestId !== identityRequestId) return;
        if (result.success) {
          set({ identity: result.identity, identityStatus: 'loaded', identityError: null });
        } else {
          set({ identityStatus: 'error', identityError: result.error, identity: null });
        }
      } catch (err) {
        warnFailure('selectConsole', err);
        if (myRequestId !== identityRequestId) return;
        set({
          identityStatus: 'error',
          identityError:
            "Couldn't read the console's identity. Check the IP is correct and the console is powered on and reachable on the network.",
          identity: null,
        });
      }
    },

    setManualIp(value) {
      set({ manualIp: value, manualIpError: null });
    },

    async submitManualIp() {
      const ip = get().manualIp.trim();
      if (ip === '') return;
      if (!isValidConsoleIp(ip)) {
        set({ manualIpError: INVALID_CONSOLE_IP_ERROR });
        return;
      }
      set({ manualIpError: null });

      if (!(await requestConsent())) {
        set({ identityStatus: 'error', identityError: CONSENT_DECLINED_MESSAGE, identity: null });
        return;
      }

      await leaveConsole(ip, get, set);
      const myRequestId = (identityRequestId += 1);
      set({ selectedIp: ip, identityStatus: 'loading', identitySource: 'manual', identityError: null });
      try {
        const result = await getApi().fetchConsoleIdentity(ip);
        if (myRequestId !== identityRequestId) return;
        if (result.success) {
          set({ identity: result.identity, identityStatus: 'loaded', identityError: null });
        } else {
          set({ identityStatus: 'error', identityError: result.error, identity: null });
        }
      } catch (err) {
        warnFailure('submitManualIp', err);
        if (myRequestId !== identityRequestId) return;
        set({
          identityStatus: 'error',
          identityError:
            "Couldn't read the console's identity. Check the IP is correct and the console is powered on and reachable on the network.",
          identity: null,
        });
      }
    },

    async startLiveState() {
      const ip = get().selectedIp;
      if (!ip) {
        set({ liveStateStatus: 'error', liveStateError: NO_CONSOLE_SELECTED_MESSAGE });
        return;
      }
      if (!(await requestConsent())) {
        set({
          liveStateStatus: 'error',
          liveStateError: CONSENT_DECLINED_MESSAGE,
          ...CLEARED_LIVE_READS,
          link: INITIAL_CONSOLE_LINK,
        });
        return;
      }
      if (!liveStateBound) {
        liveStateBound = true;
        getApi().onConsoleLiveState((evt) => {
          if ('error' in evt) {
            // Main keeps polling after a failed read, so the watch is still
            // on: say what went wrong and let the next good read clear it.
            set({ liveStateError: evt.error });
            return;
          }
          if ('meters' in evt) {
            set({
              liveMeters: evt.meters.inputs,
              liveGateGainReduction: evt.meters.gateGainReduction,
              liveDynamicsGainReduction: evt.meters.dynamicsGainReduction,
            });
            return;
          }
          if ('link' in evt) {
            set({ link: evt.link });
            return;
          }
          if ('stripDetail' in evt) {
            set({ liveStripDetail: evt.stripDetail });
            return;
          }
          if ('surfaces' in evt) {
            set({ liveSurfaces: evt.surfaces });
            return;
          }
          set({
            liveChannels: evt.channels,
            liveChannelsReadAt: evt.readAt,
            liveStateStatus: 'watching',
            liveStateError: null,
          });
        });
      }
      // Set 'starting' after the listener bind so a push that lands during
      // the round trip below can't be lost.
      set({ liveStateStatus: 'starting', liveStateError: null, link: INITIAL_CONSOLE_LINK });
      try {
        const result = await getApi().startConsoleLiveState(ip);
        if (result.success) {
          set({ liveStateStatus: 'watching', liveStateError: null });
        } else {
          set({
            liveStateStatus: 'error',
            liveStateError: result.error,
            ...CLEARED_LIVE_READS,
            link: INITIAL_CONSOLE_LINK,
          });
        }
      } catch (err) {
        warnFailure('startLiveState', err);
        set({
          liveStateStatus: 'error',
          liveStateError: LIVE_STATE_FAILED_MESSAGE,
          ...CLEARED_LIVE_READS,
          link: INITIAL_CONSOLE_LINK,
        });
      }
    },

    async stopLiveState() {
      try {
        await getApi().stopConsoleLiveState();
        set({ liveStateStatus: 'idle', liveStateError: null, ...CLEARED_LIVE_READS, link: INITIAL_CONSOLE_LINK });
      } catch (err) {
        warnFailure('stopLiveState', err);
        set({ liveStateStatus: 'error', liveStateError: LIVE_STATE_FAILED_MESSAGE });
      }
    },

    async disconnect() {
      const status = get().liveStateStatus;
      if (status === 'watching' || status === 'starting') {
        await get().stopLiveState();
        if (get().liveStateStatus === 'error') return;
      }
      identityRequestId += 1; // a reply still in flight for the old console is now stale
      set({
        selectedIp: null,
        identity: null,
        identitySource: null,
        identityStatus: 'idle',
        identityError: null,
        liveStateStatus: 'idle',
        liveStateError: null,
        ...CLEARED_LIVE_READS,
        link: INITIAL_CONSOLE_LINK,
      });
    },

    async startSceneCapture() {
      const ip = get().selectedIp;
      if (!ip) {
        set({ captureStatus: 'error', captureError: NO_CONSOLE_SELECTED_MESSAGE });
        return;
      }
      if (!(await requestConsent())) {
        set({ captureStatus: 'error', captureError: CONSENT_DECLINED_MESSAGE });
        return;
      }
      if (!captureProgressBound) {
        captureProgressBound = true;
        getApi().onConsoleSceneCaptureProgress(({ done, total }) => {
          set({ captureDone: done, captureTotal: total });
        });
      }
      set({ captureStatus: 'capturing', captureDone: 0, captureTotal: 0, captureFilePath: null, captureError: null });
      try {
        const result = await getApi().startConsoleSceneCapture(ip);
        if (result.success) {
          const captureHistory = [...get().captureHistory, result.filePath].slice(-2);
          set({ captureStatus: 'done', captureFilePath: result.filePath, captureError: null, captureHistory });
        } else {
          set({
            captureStatus: result.cancelled ? 'cancelled' : 'error',
            captureFilePath: null,
            captureError: result.error,
          });
        }
      } catch (err) {
        warnFailure('startSceneCapture', err);
        set({ captureStatus: 'error', captureFilePath: null, captureError: CAPTURE_FAILED_MESSAGE });
      }
    },

    async cancelSceneCapture() {
      try {
        await getApi().cancelConsoleSceneCapture();
      } catch (err) {
        warnFailure('cancelSceneCapture', err);
        set({ captureStatus: 'error', captureError: CAPTURE_FAILED_MESSAGE });
      }
    },

    async compareLastSceneCaptures() {
      const [pathA, pathB] = get().captureHistory;
      if (!pathA || !pathB) return;
      set({ sceneDiffStatus: 'diffing', sceneDiff: null, sceneDiffError: null, sceneDiffNameA: null, sceneDiffNameB: null });
      try {
        const result = await getApi().diffScenes({ pathA, pathB });
        if (result.ok) {
          set({
            sceneDiffStatus: 'done',
            sceneDiff: result.diff,
            sceneDiffNameA: result.nameA,
            sceneDiffNameB: result.nameB,
            sceneDiffError: null,
          });
        } else {
          set({ sceneDiffStatus: 'error', sceneDiff: null, sceneDiffError: result.error });
        }
      } catch (err) {
        warnFailure('compareLastSceneCaptures', err);
        set({ sceneDiffStatus: 'error', sceneDiff: null, sceneDiffError: SCENE_DIFF_FAILED_MESSAGE });
      }
    },
  }));
}

export const useConsoleStore = createConsoleStore(getSoundBuddy, () =>
  useConsoleNetworkConsentStore.getState().requestConsent()
);
