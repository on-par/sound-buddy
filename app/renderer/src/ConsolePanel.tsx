// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Console workspace's read-only console-facing surface (#884, #848, #989): scan the network
// for an M32R, list what answered, and show the selected console's identity
// (name, model, firmware, IP), with a manual-IP fallback labelled as the
// secondary path. Portaled by App.tsx into #tab-console. Every network action
// routes through consoleStore, which gates
// on useConsoleNetworkConsentStore's requestConsent() (Tier 2, ADR-0006) —
// per ADR-0006, the consent modal itself (not this panel) is the only path
// that ever grants consent; this panel only requests it.
//
// READ-ONLY BY CONSTRUCTION (#884, #977, #978 ADRs): every control here maps
// to one of a handful of read actions — scan, select a found console, submit
// a manual IP, or watch/stop watching live channel state and meters — none of
// which write to the console. The live channel rows themselves are
// display-only (plain <span>s, no input/button/handler), and meter levels are
// read the same read-only way. console-read-only-gate.test.ts pins this.

import type { JSX } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useConsoleStore } from './stores/consoleStore';
import { useLiveCaptureStore } from './stores/liveCaptureStore';
import type { ConsoleLinkStateDto, SceneChangeDto, SceneDiffDto } from '../../electron/ipc/api';
import { CAPTURE_LOCAL_ONLY_MESSAGE } from './stores/consoleStore';

const FADER_DB_DECIMALS = 1;

/** Fader position in engineering units (R1b). The console's "-oo" arrives as
 *  -Infinity and reads as the fader being all the way down. */
export function formatFaderDb(db: number): string {
  if (!Number.isFinite(db)) return '-∞ dB';
  return `${db.toFixed(FADER_DB_DECIMALS)} dB`;
}

const METER_DBFS_DECIMALS = 1;
const DB_PER_AMPLITUDE_DECADE = 20; // dBFS = 20*log10(amplitude)
const METER_FLOOR_DBFS = -60; // bottom of the drawn meter window
const METER_CEILING_DBFS = 0; // digital full scale; the console's headroom above it clamps here
const FULL_SCALE_PERCENT = 100;

/** A console meter value (linear, 1.0 = digital full scale) in dBFS. Silence —
 *  and any non-positive or NaN reading — is -Infinity, matching how
 *  formatFaderDb already represents "fully down". */
export function meterDbfs(linear: number): number {
  if (!(linear > 0)) return -Infinity;
  return DB_PER_AMPLITUDE_DECADE * Math.log10(linear);
}

/** Meter level in engineering units (R3a), for the readout beside each bar. */
export function formatMeterDbfs(linear: number): string {
  const db = meterDbfs(linear);
  if (!Number.isFinite(db)) return '-∞ dBFS';
  return `${db.toFixed(METER_DBFS_DECIMALS)} dBFS`;
}

/** Bar fill width, 0..100, mapping [METER_FLOOR_DBFS, METER_CEILING_DBFS] onto
 *  the bar. Clamped at both ends: below the floor reads 0, and the console's
 *  above-full-scale headroom pins at 100. */
export function meterBarPercent(linear: number): number {
  const db = meterDbfs(linear);
  if (db <= METER_FLOOR_DBFS) return 0;
  if (db >= METER_CEILING_DBFS) return FULL_SCALE_PERCENT;
  return ((db - METER_FLOOR_DBFS) / (METER_CEILING_DBFS - METER_FLOOR_DBFS)) * FULL_SCALE_PERCENT;
}

export const CONSOLE_OFFLINE_MESSAGE =
  'Console offline — it stopped answering. Check it is powered on and on this network; Sound Buddy reconnects on its own as soon as it answers again.';
export const CONSOLE_METERS_DEGRADED_MESSAGE =
  'Console meters unavailable — the console may already have four remote clients connected. Channel state is still being polled, and meters resume on their own once the console sends them again.';

/** The one degraded-state sentence for the current link (#886), or null when
 *  the link is healthy or not yet known. Offline wins over degraded meters:
 *  a console that is gone explains the missing meters. */
export function consoleLinkMessage(link: ConsoleLinkStateDto): string | null {
  if (link.status === 'offline') return CONSOLE_OFFLINE_MESSAGE;
  if (link.metersDegraded) return CONSOLE_METERS_DEGRADED_MESSAGE;
  return null;
}

export function captureProgressPercent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (done / total) * 100));
}

export function captureStatusLine(
  status: 'idle' | 'capturing' | 'done' | 'cancelled' | 'error',
  done: number,
  total: number,
  filePath: string | null
): string | null {
  if (status === 'capturing') return total > 0 ? `Capturing ${done} of ${total} scene values…` : 'Starting scene capture…';
  if (status === 'done' && filePath) return `Saved to ${filePath}. It stays on this Mac until you choose to share it.`;
  if (status === 'cancelled') return 'Scene capture cancelled. No partial file was saved.';
  return null;
}

export function formatSceneValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return value === -Infinity ? '-∞' : '—';
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return String(value);
}

type SceneDiffGroup = { key: keyof SceneDiffDto['bySection']; title: string; changes: SceneChangeDto[] };

export function sceneDiffGroups(diff: SceneDiffDto | null): SceneDiffGroup[] {
  if (!diff) return [];
  const groups: SceneDiffGroup[] = [
    { key: 'channels', title: 'Channels', changes: diff.bySection.channels },
    { key: 'dcas', title: 'DCA', changes: diff.bySection.dcas },
    { key: 'main', title: 'Main', changes: diff.bySection.main },
  ];
  return groups.filter((g) => g.changes.length > 0);
}

export default function ConsolePanel(): JSX.Element | null {
  const appMode = useStoreShallow(useLiveCaptureStore, (s) => s.appMode);
  const s = useStoreShallow(useConsoleStore, (st) => ({
    scanStatus: st.scanStatus,
    found: st.found,
    scanError: st.scanError,
    selectedIp: st.selectedIp,
    identity: st.identity,
    identitySource: st.identitySource,
    identityStatus: st.identityStatus,
    identityError: st.identityError,
    manualIp: st.manualIp,
    manualIpError: st.manualIpError,
    liveChannels: st.liveChannels,
    liveStateStatus: st.liveStateStatus,
    liveStateError: st.liveStateError,
    liveMeters: st.liveMeters,
    link: st.link,
    captureStatus: st.captureStatus,
    captureDone: st.captureDone,
    captureTotal: st.captureTotal,
    captureFilePath: st.captureFilePath,
    captureError: st.captureError,
    captureHistory: st.captureHistory,
    sceneDiffStatus: st.sceneDiffStatus,
    sceneDiff: st.sceneDiff,
    sceneDiffNameA: st.sceneDiffNameA,
    sceneDiffNameB: st.sceneDiffNameB,
    sceneDiffError: st.sceneDiffError,
  }));

  if (appMode !== 'console') return null;

  const linkMessage = consoleLinkMessage(s.link);
  const captureLine = captureStatusLine(s.captureStatus, s.captureDone, s.captureTotal, s.captureFilePath);
  const capturePercent = captureProgressPercent(s.captureDone, s.captureTotal);
  const diffGroups = sceneDiffGroups(s.sceneDiff);
  const totalSceneChanges = s.sceneDiff?.changes.length ?? 0;

  return (
    <div className="console-panel">
      <h3 id="console-panel-title">Console</h3>
      <button
        type="button"
        id="console-scan"
        className="btn btn-secondary"
        disabled={s.scanStatus === 'scanning'}
        /* c8 ignore next -- click dispatch, no jsdom */
        onClick={() => void useConsoleStore.getState().scan()}
      >
        {s.scanStatus === 'scanning' ? 'Scanning…' : 'Scan for console'}
      </button>

      {s.scanError && (
        <p id="console-scan-error" role="alert">
          {s.scanError}
        </p>
      )}

      {s.scanStatus === 'done' && s.found.length === 0 ? (
        <p id="console-scan-empty">No console answered the scan — enter its IP manually below.</p>
      ) : (
        <ul id="console-found">
          {s.found.map((c) => (
            <li key={c.ip}>
              <button
                type="button"
                data-console-ip={c.ip}
                aria-current={c.ip === s.selectedIp ? true : undefined}
                /* c8 ignore next -- click dispatch, no jsdom */
                onClick={() => void useConsoleStore.getState().selectConsole(c.ip)}
              >
                {c.model} · {c.ip}
              </button>
            </li>
          ))}
        </ul>
      )}

      {s.identityStatus === 'loading' && <p id="console-identity-loading">Reading console identity…</p>}
      {s.identityStatus === 'error' && (
        <p id="console-identity-error" role="alert">
          {s.identityError}
        </p>
      )}
      {s.identityStatus === 'loaded' && s.identity && (
        <>
          {s.identitySource === 'manual' && (
            <span id="console-identity-source" className="console-secondary-tag">
              Secondary — manual entry. Scanning is the primary way to find a console.
            </span>
          )}
          <dl id="console-identity">
            <dt>Name</dt>
            <dd>{s.identity.name ?? '—'}</dd>
            <dt>Model</dt>
            <dd>{s.identity.model}</dd>
            <dt>Firmware</dt>
            <dd>{s.identity.firmware}</dd>
            <dt>IP</dt>
            <dd>{s.identity.ip}</dd>
          </dl>
        </>
      )}

      <button
        type="button"
        id="console-live-toggle"
        className="btn btn-secondary"
        disabled={!s.selectedIp}
        /* c8 ignore next 4 -- click dispatch, no jsdom */
        onClick={() =>
          s.liveStateStatus === 'watching' || s.liveStateStatus === 'starting'
            ? void useConsoleStore.getState().stopLiveState()
            : void useConsoleStore.getState().startLiveState()
        }
      >
        {s.liveStateStatus === 'watching' || s.liveStateStatus === 'starting' ? 'Stop watching' : 'Watch channel state'}
      </button>

      {s.liveStateError && (
        <p id="console-live-error" role="alert">
          {s.liveStateError}
        </p>
      )}

      {linkMessage && (
        <p id="console-link-status" role="status">
          {linkMessage}
        </p>
      )}

      {s.liveStateStatus === 'starting' && s.liveChannels.length === 0 && (
        <p id="console-live-waiting">Reading channel state…</p>
      )}

      {s.liveChannels.length > 0 && (
        <ul id="console-channel-list">
          {s.liveChannels.map((c) => {
            // liveMeters is index-0-based over channels 1..32; a frame that has
            // not arrived yet (or a channel past the frame's width) reads as silence.
            const level = s.liveMeters[c.index - 1] ?? 0;
            return (
              <li key={c.index} data-channel-index={c.index} className="console-channel-row">
                <span className="console-channel-name">{c.name === '' ? `Ch ${c.index}` : c.name}</span>
                <span className="console-channel-fader">{formatFaderDb(c.faderDb)}</span>
                <span className={c.on ? 'console-channel-on' : 'console-channel-off'}>{c.on ? 'ON' : 'OFF'}</span>
                {/* aria-hidden: the bar is a visual duplicate of the dBFS text beside it. */}
                <span className="console-channel-meter" aria-hidden="true">
                  <span className="console-channel-meter-fill" style={{ width: `${meterBarPercent(level)}%` }} />
                </span>
                <span className="console-channel-level">{formatMeterDbfs(level)}</span>
              </li>
            );
          })}
        </ul>
      )}

      <section className="console-scene-capture" aria-labelledby="console-capture-title">
        <h4 id="console-capture-title">Scene capture</h4>
        <p id="console-capture-privacy">{CAPTURE_LOCAL_ONLY_MESSAGE}</p>
        <div className="console-capture-actions">
          <button
            type="button"
            id="console-capture"
            className="btn btn-secondary"
            disabled={!s.selectedIp || s.captureStatus === 'capturing'}
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => void useConsoleStore.getState().startSceneCapture()}
          >
            {s.captureStatus === 'capturing' ? 'Capturing…' : 'Capture scene'}
          </button>
          {s.captureStatus === 'capturing' && (
            <button
              type="button"
              id="console-capture-cancel"
              className="btn btn-secondary"
              /* c8 ignore next -- click dispatch, no jsdom */
              onClick={() => void useConsoleStore.getState().cancelSceneCapture()}
            >
              Cancel
            </button>
          )}
        </div>
        {s.captureStatus === 'capturing' && (
          <div id="console-capture-progress" className="console-capture-progress">
            <span className="console-capture-progress-bar" style={{ width: `${capturePercent}%` }} />
            <span id="console-capture-percent">{Math.round(capturePercent)}%</span>
          </div>
        )}
        {captureLine && (
          <p id="console-capture-status" role="status">
            {captureLine}
          </p>
        )}
        {s.captureStatus === 'error' && s.captureError && (
          <p id="console-capture-error" role="alert">
            {s.captureError}
          </p>
        )}
        <div className="console-diff-actions">
          <button
            type="button"
            id="console-diff"
            className="btn btn-secondary"
            disabled={s.captureHistory.length < 2 || s.sceneDiffStatus === 'diffing'}
            /* c8 ignore next -- click dispatch, no jsdom */
            onClick={() => void useConsoleStore.getState().compareLastSceneCaptures()}
          >
            {s.sceneDiffStatus === 'diffing' ? 'Comparing…' : 'Compare last two'}
          </button>
        </div>
        {s.sceneDiffStatus === 'diffing' && <p id="console-diff-status">Comparing local captures…</p>}
        {s.sceneDiffStatus === 'error' && s.sceneDiffError && (
          <p id="console-diff-error" role="alert">
            {s.sceneDiffError}
          </p>
        )}
        {s.sceneDiffStatus === 'done' && totalSceneChanges === 0 && (
          <p id="console-diff-empty">No differences between these two captures.</p>
        )}
        {s.sceneDiffStatus === 'done' && totalSceneChanges > 0 && (
          <div id="console-diff-results">
            <p className="console-diff-summary">
              {s.sceneDiffNameA ?? 'Before'} → {s.sceneDiffNameB ?? 'After'} · {totalSceneChanges} change
              {totalSceneChanges === 1 ? '' : 's'}
            </p>
            {diffGroups.map((group) => (
              <section key={group.key} className="console-diff-group" aria-labelledby={`console-diff-${group.key}`}>
                <h5 id={`console-diff-${group.key}`}>{group.title}</h5>
                <ul>
                  {group.changes.map((change) => (
                    <li key={change.path} className="console-diff-row">
                      <span className="console-diff-label">{change.label}</span>
                      <span className="console-diff-values">
                        {formatSceneValue(change.from)} → {formatSceneValue(change.to)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </section>

      <label htmlFor="console-manual-ip">Console IP (fallback)</label>
      <p>Use this when the scan finds nothing — a different subnet or a blocked broadcast. Scanning is the primary path.</p>
      <input
        id="console-manual-ip"
        type="text"
        value={s.manualIp}
        /* c8 ignore next -- change dispatch, no jsdom */
        onChange={(e) => useConsoleStore.getState().setManualIp(e.target.value)}
      />
      <button
        type="button"
        id="console-manual-submit"
        className="btn btn-secondary"
        disabled={s.manualIp.trim() === ''}
        /* c8 ignore next -- click dispatch, no jsdom */
        onClick={() => void useConsoleStore.getState().submitManualIp()}
      >
        Use this IP
      </button>
      {s.manualIpError && (
        <p id="console-manual-error" role="alert">
          {s.manualIpError}
        </p>
      )}

      <p className="console-readonly-note">Sound Buddy only reads from the console — it never changes console settings.</p>
    </div>
  );
}
