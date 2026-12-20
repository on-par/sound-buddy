// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Session offers and capture chrome: the arm hint, the post-stop session
// offer rows, the live report-card cue, and the shared status line
// (liveCaptureStore slice).

import type { LiveCaptureSet } from './types';

// The post-stop session offer rows (TD-001 slice 6i, #712) — discrete
// lifecycle state the 6i capture-lifecycle module writes and the
// LiveSessionOffers.tsx island renders: sessionDir shows #rec-offer,
// reportCard shows #rc-offer, notEnoughData shows #rc-not-enough.
export interface SessionOffers {
  sessionDir: string | null;
  reportCard: boolean;
  notEnoughData: boolean;
}

export interface SessionChromeSlice {
  // The inline "arm at least one strip" hint near the Start button (#43) —
  // store-owned since TD-001 slice 6h (#711): the 6i capture-lifecycle
  // callbacks write showArmHint/hideArmHint here and LiveArmHint.tsx renders
  // #arm-hint reactively, replacing the deleted DOM-writing showArmHint/
  // hideArmHint in inline-app.js.
  armHint: { visible: boolean; text: string };

  // Post-stop session chrome (TD-001 slice 6i, #712): sessionOffers drives
  // LiveSessionOffers.tsx's three offer rows, liveCueVisible drives the
  // #live-rc-cue cue (idle-visible, hidden while a capture runs — the #776
  // resume keeps it visible across the auto monitor-restart), and
  // liveStatusText drives LiveStatusLine.tsx's shared #live-status line
  // (written by both the capture-lifecycle module for capture status and by
  // rigStore for rig-apply notices — single-owned now, replacing rig-panel.ts's
  // deleted DOM helper).
  sessionOffers: SessionOffers;
  liveCueVisible: boolean;
  liveStatusText: string | null;

  /** Shows the inline arm hint (beforeStartCapture/promoteToRecording's
   *  blocking reasons surface through it, #43) — replaces the deleted
   *  DOM-writing showArmHint in inline-app.js (TD-001 slice 6h, #711). */
  showArmHint(text: string): void;
  /** Hides the inline arm hint — replaces the deleted hideArmHint. */
  hideArmHint(): void;
  /** Patches the post-stop session offer rows (TD-001 slice 6i, #712) —
   *  sessionDir/#rec-offer, reportCard/#rc-offer, notEnoughData/#rc-not-enough.
   *  setSessionOffers merges a partial patch so the three offers are written
   *  independently. */
  setSessionOffers(patch: Partial<SessionOffers>): void;
  /** Shows/hides the #live-rc-cue "listening builds a live Report Card" cue. */
  setLiveCueVisible(visible: boolean): void;
  /** Sets the shared #live-status line text (capture status + rig notices);
   *  null/'' hides the line. */
  setLiveStatusText(text: string | null): void;
}

export function createSessionChromeSlice(set: LiveCaptureSet): SessionChromeSlice {
  return {
    armHint: { visible: false, text: '' },

    // Idle post-stop chrome defaults (TD-001 slice 6i, #712): no offers, the
    // live-report-card cue visible, no status text.
    sessionOffers: { sessionDir: null, reportCard: false, notEnoughData: false },
    liveCueVisible: true,
    liveStatusText: null,

    // The inline arm hint (#43) — ported from inline-app.js's showArmHint/
    // hideArmHint (TD-001 slice 6h, #711): the 6i capture-lifecycle callbacks
    // write these and LiveArmHint.tsx renders #arm-hint reactively. hideArmHint
    // keeps the last text (only toggles visibility), mirroring the old DOM
    // write which only flipped display.
    showArmHint(text) {
      set({ armHint: { visible: true, text } });
    },

    hideArmHint() {
      set((state) => ({ armHint: { ...state.armHint, visible: false } }));
    },

    setSessionOffers(patch) {
      set((state) => ({ sessionOffers: { ...state.sessionOffers, ...patch } }));
    },

    setLiveCueVisible(visible) {
      set({ liveCueVisible: visible });
    },

    setLiveStatusText(text) {
      set({ liveStatusText: text });
    },
  };
}
