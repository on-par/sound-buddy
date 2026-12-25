// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Soundcheck panel state (ADR-0176). Main owns the session, every value and
// every safety decision. This store mirrors main's pushed state, holds the
// engineer's setup picks, and sends requests that name a step or strip by id.
// The API is injected so the store is testable without Electron.

import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type {
  SoundcheckMode,
  SoundcheckResult,
  SoundcheckSessionState,
  StartSoundcheckSessionRequest,
  VirtualSoundcheckApi,
} from '../../../electron/ipc/virtual-soundcheck-contract';
import { errorCode } from '../input-level';
import { REQUEST_FAILED_COPY, STATE_FAILED_COPY, UNAVAILABLE_COPY } from '../virtual-soundcheck/copy';
import { REQUEST, type MappingPicks } from '../virtual-soundcheck/view';

const API_METHODS = [
  'startSoundcheckSession',
  'stopSoundcheckSession',
  'startSoundcheckChannel',
  'stopSoundcheckChannel',
  'armSoundcheckApply',
  'disarmSoundcheckApply',
  'applySoundcheckStep',
  'runSoundcheckAutoMix',
  'revertSoundcheckChannel',
  'revertSoundcheckSession',
  'getSoundcheckState',
  'onSoundcheckState',
] as const satisfies readonly (keyof VirtualSoundcheckApi)[];

/**
 * The one place that reaches the bridge. SoundBuddyApi gains these methods in
 * T2-INT, which removes the cast. null while preload does not expose them all.
 */
export function virtualSoundcheckApi(
  bridge: unknown = typeof window === 'undefined' ? undefined : window.soundBuddy,
): VirtualSoundcheckApi | null {
  const api = bridge as Partial<VirtualSoundcheckApi> | null | undefined;
  return api && API_METHODS.every((m) => typeof api[m] === 'function') ? (api as VirtualSoundcheckApi) : null;
}

export interface VirtualSoundcheckState {
  available: boolean;
  /** Main's last pushed state, or null before the first one. */
  session: SoundcheckSessionState | null;
  modeChoice: SoundcheckMode;
  /** The engineer's channel picks, and the recording they belong to. */
  picks: MappingPicks;
  picksDir: string | null;
  /** Requests still waiting for main (REQUEST keys). */
  pending: string[];
  requestError: string | null;
  /** The session the open arm dialog asks about, or null while it is closed. */
  armDialogSessionId: string | null;
  /** The session whose first arm the engineer already confirmed. */
  acknowledgedSessionId: string | null;
  /** Listen for state (once) and read the current one. */
  connect(): Promise<void>;
  setMode(mode: SoundcheckMode): void;
  setPicks(sessionDir: string, picks: MappingPicks): void;
  startSession(request: StartSoundcheckSessionRequest): Promise<void>;
  stopSession(): Promise<void>;
  measureChannel(channel: number): Promise<void>;
  stopChannel(channel: number): Promise<void>;
  /** Arms, or opens the dialog on the first arm of a session. */
  requestArm(): Promise<void>;
  confirmArm(): Promise<void>;
  cancelArm(): void;
  disarm(): Promise<void>;
  applyStep(stepId: string): Promise<void>;
  revertChannel(channel: number): Promise<void>;
  revertFxReturn(fxReturn: number): Promise<void>;
  revertSession(): Promise<void>;
}

export type VirtualSoundcheckStore = UseBoundStore<StoreApi<VirtualSoundcheckState>>;

/** Identifiers and codes only: main's message can name channels, so it stays out of the log. */
function warn(action: string, code: string): void {
  console.warn('virtual-soundcheck-store', { action, code });
}

export function createVirtualSoundcheckStore(getApi: () => VirtualSoundcheckApi | null): VirtualSoundcheckStore {
  // The push channel has no unsubscribe, so it is bound once per store.
  let bound = false;
  // Counts state arrivals and reads, so a slow read never replaces a newer state.
  let stateVersion = 0;

  return create<VirtualSoundcheckState>()((set, get) => {
    async function send(key: string, call: (api: VirtualSoundcheckApi) => Promise<SoundcheckResult>): Promise<void> {
      const api = getApi();
      if (!api) {
        warn(key, 'api-unavailable');
        set({ available: false, requestError: UNAVAILABLE_COPY });
        return;
      }
      set((s) => ({ pending: [...s.pending, key], requestError: null }));
      try {
        const result = await call(api);
        if (!result.success) {
          warn(key, 'refused');
          set({ requestError: result.error });
        }
      } catch (err) {
        warn(key, errorCode(err));
        set({ requestError: REQUEST_FAILED_COPY });
      } finally {
        set((s) => {
          const at = s.pending.indexOf(key);
          return { pending: s.pending.filter((_, i) => i !== at) };
        });
      }
    }

    /** A state from main also settles an earlier failed read. */
    const receive = (session: SoundcheckSessionState) =>
      set((s) => ({ session, requestError: s.requestError === STATE_FAILED_COPY ? null : s.requestError }));

    const arm = () => send(REQUEST.arm, (api) => api.armSoundcheckApply());

    return {
      available: getApi() !== null,
      session: null,
      modeChoice: 'suggest',
      picks: {},
      picksDir: null,
      pending: [],
      requestError: null,
      armDialogSessionId: null,
      acknowledgedSessionId: null,

      async connect() {
        const api = getApi();
        set({ available: api !== null });
        if (!api) {
          warn('connect', 'api-unavailable');
          return;
        }
        const version = (stateVersion += 1);
        try {
          if (!bound) {
            api.onSoundcheckState((session) => {
              stateVersion += 1;
              receive(session);
            });
            bound = true;
          }
          const session = await api.getSoundcheckState();
          if (version === stateVersion) receive(session);
        } catch (err) {
          warn('get-state', errorCode(err));
          if (version === stateVersion) set({ requestError: STATE_FAILED_COPY });
        }
      },

      setMode(modeChoice) {
        set({ modeChoice });
      },
      setPicks(picksDir, picks) {
        set({ picksDir, picks });
      },

      startSession: (request) => send(REQUEST.start, (api) => api.startSoundcheckSession(request)),
      async stopSession() {
        set({ armDialogSessionId: null });
        await send(REQUEST.stop, (api) => api.stopSoundcheckSession());
      },
      measureChannel: (channel) => send(REQUEST.measure(channel), (api) => api.startSoundcheckChannel({ channel })),
      stopChannel: (channel) => send(REQUEST.stopChannel(channel), (api) => api.stopSoundcheckChannel({ channel })),

      async requestArm() {
        const sessionId = get().session?.sessionId ?? null;
        if (sessionId === null) {
          warn(REQUEST.arm, 'no-session');
          return;
        }
        if (get().acknowledgedSessionId === sessionId) await arm();
        else set({ armDialogSessionId: sessionId });
      },
      async confirmArm() {
        const sessionId = get().armDialogSessionId;
        set({ armDialogSessionId: null });
        // The answer covers only the session the dialog asked about.
        if (sessionId === null || sessionId !== get().session?.sessionId) {
          warn(REQUEST.arm, 'session-changed');
          return;
        }
        set({ acknowledgedSessionId: sessionId });
        await arm();
      },
      cancelArm() {
        set({ armDialogSessionId: null });
      },
      disarm: () => send(REQUEST.disarm, (api) => api.disarmSoundcheckApply()),

      applyStep: (stepId) => send(REQUEST.apply(stepId), (api) => api.applySoundcheckStep({ stepId })),
      revertChannel: (channel) => send(REQUEST.revertChannel(channel), (api) => api.revertSoundcheckChannel({ channel })),
      revertFxReturn: (fxReturn) =>
        send(REQUEST.revertFxReturn(fxReturn), (api) => api.revertSoundcheckChannel({ fxReturn })),
      revertSession: () => send(REQUEST.revertSession, (api) => api.revertSoundcheckSession()),
    };
  });
}

export const useVirtualSoundcheckStore = createVirtualSoundcheckStore(() => virtualSoundcheckApi());
