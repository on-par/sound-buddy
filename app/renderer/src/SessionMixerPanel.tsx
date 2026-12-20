// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// The Session-tab mixer (ADR-0173): a dense, console-style strip row docked
// under the timeline. Track strips (fader, pan, mute/solo, destination, sends,
// direct out), group/aux buses (rename, fader, mute, output, print), the main
// strip, and Bounce. Every control carries data-* attributes and routes
// through session-mixer-actions.ts, so the behaviour is unit-tested there and
// this file is markup plus a few lines of event glue. Each strip's Inserts
// slot holds its Audio Unit chain (#1951): bypass, reorder, remove, and
// + Insert, which opens one add-insert picker fed by the native helper's
// plugin list. Inserts are rendered by Bounce (native engine); live playback
// cannot run them yet, and the panel says so rather than pretending.

import type { ChangeEvent, FocusEvent, KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { useStoreShallow } from './stores/useStoreShallow';
import { useSessionMixStore, type BounceState, type BusLevel, type InsertPickerState } from './stores/sessionMixStore';
import { useSoundcheckStore } from './stores/soundcheckStore';
import { dispatchMixerEvent } from './session-mixer-actions';
import {
  FADER_FLOOR_DB,
  MAX_GAIN_DB,
  anySolo,
  channelsToValue,
  destinationOptions,
  faderValue,
  formatDb,
  formatPan,
  meterPercent,
  outputOptions,
  sendTargets,
  stripViews,
  type MixerOption,
  type MixerStripView,
} from './session-mixer-state';
import {
  MAIN_OWNER,
  busOwner,
  groupPlugins,
  mixHasInserts,
  parseInsertOwner,
  trackOwner,
} from './session-mixer-inserts';
import type { MixBusDto, MixInsertDto, MixMainDto, MixPluginDto, SessionMixDto } from '../../electron/ipc/api';

const FADER_STEP_DB = 0.5;
const PAN_MIN = -100;
const PAN_MAX = 100;
const PAN_SCALE = 100;
const INSERTS_NOTE = 'Inserts are heard in Bounce. Live playback plays this mix without them for now.';

/* c8 ignore start -- React event glue (no jsdom in this harness: renderToString
   dispatches no events). Each handler only reads the control's data-* and value
   and hands them to dispatchMixerEvent, whose every branch is unit-tested in
   session-mixer-actions.test.ts; the wiring itself is driven end to end by
   renderer/src/session-mixer.e2e.spec.ts. */
function onControl(e: ChangeEvent<HTMLInputElement | HTMLSelectElement> | MouseEvent<HTMLButtonElement>): void {
  const el = e.currentTarget;
  dispatchMixerEvent({ ...el.dataset }, 'value' in el ? el.value : '', useSessionMixStore.getState());
}

function onNameCommit(e: FocusEvent<HTMLInputElement>): void {
  dispatchMixerEvent({ ...e.currentTarget.dataset }, e.currentTarget.value, useSessionMixStore.getState());
}

function onNameKey(e: KeyboardEvent<HTMLInputElement>): void {
  if (e.key === 'Enter') e.currentTarget.blur();
}

function onPickerKey(e: KeyboardEvent<HTMLElement>): void {
  if (e.key === 'Escape') useSessionMixStore.getState().closeInsertPicker();
}
/* c8 ignore stop */

function Select({ label, action, value, options, track, bus }: {
  label: string; action: string; value: string; options: MixerOption[]; track?: string; bus?: string;
}): ReactElement {
  return (
    <select className="session-mixer-select" aria-label={label} data-action={action} data-track={track} data-bus={bus} value={value} onChange={onControl}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

function Fader({ label, action, gainDb, track, bus }: { label: string; action: string; gainDb: number; track?: string; bus?: string }): ReactElement {
  return (
    <div className="session-mixer-fader">
      <input
        type="range" className="session-mixer-fader-input" aria-label={label} data-action={action} data-track={track} data-bus={bus}
        min={FADER_FLOOR_DB} max={MAX_GAIN_DB} step={FADER_STEP_DB} value={faderValue(gainDb)} onChange={onControl}
      />
      <output className="session-mixer-readout">{formatDb(gainDb)}</output>
    </div>
  );
}

function Toggle({ label, text, action, pressed, track, bus, tone }: {
  label: string; text: string; action: string; pressed: boolean; track?: string; bus?: string; tone: string;
}): ReactElement {
  return (
    <button
      type="button" className={`session-mixer-toggle session-mixer-${tone}`} data-action={action} data-track={track} data-bus={bus}
      aria-label={label} aria-pressed={pressed} onClick={onControl}
    >{text}</button>
  );
}

function Meter({ level, playing }: { level: BusLevel | undefined; playing: boolean }): ReactElement {
  const pct = playing ? meterPercent(level?.peak) : 0;
  return (
    <div className="session-mixer-meter" aria-hidden="true">
      <div className={`session-mixer-meter-fill${playing && level?.clipping ? ' session-mixer-meter-clip' : ''}`} style={{ height: `${pct}%` }} />
    </div>
  );
}

function InsertSlot({ insert, index, count, owner, label }: {
  insert: MixInsertDto; index: number; count: number; owner: string; label: string;
}): ReactElement {
  const data = { 'data-owner': owner, 'data-index': String(index) };
  return (
    <div
      className={`session-mixer-insert${insert.bypass ? ' session-mixer-insert-bypassed' : ''}`}
      title={insert.bypass ? `${insert.name} (bypassed)` : insert.name}
    >
      <button
        type="button" className="session-mixer-insert-bypass" data-action="insert-bypass" {...data}
        aria-label={`Bypass ${insert.name} on ${label}`} aria-pressed={insert.bypass} onClick={onControl}
      >⏻</button>
      <span className="session-mixer-insert-name">{insert.name}</span>
      <span className="session-mixer-insert-tools">
        <button
          type="button" className="session-mixer-x" data-action="insert-up" {...data} disabled={index === 0}
          aria-label={`Move ${insert.name} earlier on ${label}`} onClick={onControl}
        >↑</button>
        <button
          type="button" className="session-mixer-x" data-action="insert-down" {...data} disabled={index === count - 1}
          aria-label={`Move ${insert.name} later on ${label}`} onClick={onControl}
        >↓</button>
        <button
          type="button" className="session-mixer-x" data-action="insert-remove" {...data}
          aria-label={`Remove ${insert.name} from ${label}`} onClick={onControl}
        >×</button>
      </span>
    </div>
  );
}

function Inserts({ inserts, owner, label }: { inserts: MixInsertDto[]; owner: string; label: string }): ReactElement {
  return (
    <div className="session-mixer-inserts" role="group" aria-label={`${label} inserts`}>
      {inserts.map((ins, i) => (
        <InsertSlot key={`${i}:${ins.componentId}`} insert={ins} index={i} count={inserts.length} owner={owner} label={label} />
      ))}
      <button
        type="button" className="session-mixer-insert-add" data-command="insert-picker-open" data-owner={owner}
        aria-label={`Add an insert to ${label}`} onClick={onControl}
      >+ Insert</button>
    </div>
  );
}

function PluginList({ plugins, query, owner }: { plugins: MixPluginDto[]; query: string; owner: string }): ReactElement {
  if (plugins.length === 0) return <p className="session-mixer-picker-msg">No Audio Unit effects are installed.</p>;
  const groups = groupPlugins(plugins, query);
  if (groups.length === 0) return <p className="session-mixer-picker-msg">{`No Audio Units match “${query.trim()}”.`}</p>;
  return (
    <div className="session-mixer-picker-list">
      {groups.map((g) => (
        <div className="session-mixer-picker-group" key={g.manufacturer} role="group" aria-label={g.manufacturer}>
          <div className="session-mixer-picker-maker">{g.manufacturer}</div>
          {g.plugins.map((p) => (
            <button
              type="button" key={p.componentId} className="session-mixer-picker-item"
              data-action="insert-add" data-owner={owner} data-component={p.componentId} data-name={p.name} onClick={onControl}
            >{p.name}</button>
          ))}
        </div>
      ))}
    </div>
  );
}

function InsertPicker({ picker, label, plugins, loading, error }: {
  picker: InsertPickerState; label: string; plugins: MixPluginDto[] | null; loading: boolean; error: string | null;
}): ReactElement {
  let body: ReactElement;
  if (error) {
    body = (
      <p className="session-mixer-picker-msg session-mixer-status-error">
        {error}{' '}
        <button type="button" className="session-mixer-link" data-command="insert-plugins-retry" onClick={onControl}>Try again</button>
      </p>
    );
  } else if (loading || plugins === null) {
    body = <p className="session-mixer-picker-msg">Finding Audio Units…</p>;
  } else {
    body = <PluginList plugins={plugins} query={picker.query} owner={picker.owner} />;
  }
  return (
    <div className="session-mixer-picker" role="dialog" aria-label={`Add an Audio Unit to ${label}`} onKeyDown={onPickerKey}>
      <div className="session-mixer-picker-head">
        <span className="session-mixer-picker-title">{`Add an insert to ${label}`}</span>
        <input
          type="search" className="session-mixer-picker-search" data-command="insert-search" aria-label="Search Audio Units"
          placeholder="Search" value={picker.query} onChange={onControl} autoFocus
        />
        <button type="button" className="session-mixer-btn" data-command="insert-picker-close" onClick={onControl}>Close</button>
      </div>
      {body}
    </div>
  );
}

/** Who an owner string names, as the engineer sees it; null when gone. */
function ownerLabel(owner: string, mix: SessionMixDto, views: MixerStripView[]): string | null {
  const o = parseInsertOwner(owner);
  if (!o) return null;
  if (o.kind === 'main') return 'Main';
  if (o.kind === 'track') return views.find((v) => v.strip.trackId === o.id)?.label ?? null;
  return mix.buses.find((b) => b.id === o.id)?.name ?? null;
}

function TrackStrip({ view, mix, deviceChannels, soloActive }: {
  view: MixerStripView; mix: SessionMixDto; deviceChannels: number; soloActive: boolean;
}): ReactElement {
  const { strip, label, stereo } = view;
  const id = strip.trackId;
  const soloMuted = soloActive && !strip.solo;
  const targets = sendTargets(mix, strip);
  const busName = (busId: string) => mix.buses.find((b) => b.id === busId)?.name ?? busId;
  return (
    <div className={`session-mixer-strip session-mixer-track${soloMuted ? ' session-mixer-solo-muted' : ''}`} data-strip={id} aria-label={`${label} strip`}>
      <div className="session-mixer-name" title={label}>{label}{stereo ? <span className="session-mixer-badge">ST</span> : null}</div>
      <Inserts inserts={strip.inserts} owner={trackOwner(id)} label={label} />
      <div className="session-mixer-sends">
        {strip.sends.map((send) => (
          <div className="session-mixer-send" key={send.busId}>
            <span className="session-mixer-send-name">{busName(send.busId)}</span>
            <input
              type="range" className="session-mixer-send-level" aria-label={`${label} send to ${busName(send.busId)} level`}
              data-action="send-level" data-track={id} data-bus={send.busId}
              min={FADER_FLOOR_DB} max={MAX_GAIN_DB} step={FADER_STEP_DB} value={faderValue(send.levelDb)} onChange={onControl}
            />
            <button
              type="button" className="session-mixer-send-timing" data-action="send-timing" data-track={id} data-bus={send.busId}
              aria-pressed={send.timing === 'pre'} aria-label={`${label} send to ${busName(send.busId)} pre-fader`} onClick={onControl}
            >{send.timing === 'pre' ? 'Pre' : 'Post'}</button>
            <button
              type="button" className="session-mixer-x" data-action="send-remove" data-track={id} data-bus={send.busId}
              aria-label={`Remove the send from ${label} to ${busName(send.busId)}`} onClick={onControl}
            >×</button>
          </div>
        ))}
        {targets.length > 0 ? (
          <Select
            label={`Add a send from ${label}`} action="send-add" track={id} value=""
            options={[{ value: '', label: '+ Send' }, ...targets.map((b) => ({ value: b.id, label: b.name }))]}
          />
        ) : null}
      </div>
      <div className="session-mixer-pan">
        <input
          type="range" className="session-mixer-pan-input" aria-label={`${label} pan`} data-action="track-pan" data-track={id}
          min={PAN_MIN} max={PAN_MAX} step={1} value={Math.round(strip.pan * PAN_SCALE)} onChange={onControl}
        />
        <output className="session-mixer-readout">{formatPan(strip.pan)}</output>
      </div>
      <Fader label={`${label} fader`} action="track-gain" track={id} gainDb={strip.gainDb} />
      <div className="session-mixer-buttons">
        <Toggle label={`Mute ${label}`} text="M" action="track-mute" track={id} pressed={strip.mute} tone="mute" />
        <Toggle label={`Solo ${label}`} text="S" action="track-solo" track={id} pressed={strip.solo} tone="solo" />
      </div>
      <Select label={`${label} destination`} action="track-dest" track={id} value={strip.destination} options={destinationOptions(mix)} />
      <Select
        label={`${label} direct out`} action="track-direct" track={id} value={channelsToValue(strip.directOut)}
        options={outputOptions(deviceChannels, { none: true }, strip.directOut)}
      />
    </div>
  );
}

function BusStrip({ bus, deviceChannels, level, playing }: { bus: MixBusDto; deviceChannels: number; level: BusLevel | undefined; playing: boolean }): ReactElement {
  const routed = bus.output === 'main' ? null : bus.output;
  return (
    <div className={`session-mixer-strip session-mixer-bus session-mixer-bus-${bus.kind}`} data-strip={bus.id} aria-label={`${bus.name} bus`}>
      <div className="session-mixer-bus-head">
        <input
          key={bus.name} className="session-mixer-bus-name" aria-label={`Rename ${bus.name}`} data-action="bus-name" data-bus={bus.id}
          defaultValue={bus.name} onBlur={onNameCommit} onKeyDown={onNameKey}
        />
        <button type="button" className="session-mixer-x" data-action="bus-remove" data-bus={bus.id} aria-label={`Remove ${bus.name}`} onClick={onControl}>×</button>
      </div>
      <span className="session-mixer-kind">{bus.kind === 'group' ? 'Group' : 'Aux'}</span>
      <Inserts inserts={bus.inserts} owner={busOwner(bus.id)} label={bus.name} />
      <div className="session-mixer-fader-row">
        <Fader label={`${bus.name} fader`} action="bus-gain" bus={bus.id} gainDb={bus.gainDb} />
        <Meter level={level} playing={playing} />
      </div>
      <div className="session-mixer-buttons">
        <Toggle label={`Mute ${bus.name}`} text="M" action="bus-mute" bus={bus.id} pressed={bus.mute} tone="mute" />
        <Toggle label={`Print ${bus.name} to its own WAV`} text="Print" action="bus-print" bus={bus.id} pressed={bus.print} tone="print" />
      </div>
      <Select
        label={`${bus.name} output`} action="bus-output" bus={bus.id} value={channelsToValue(bus.output)}
        options={outputOptions(deviceChannels, { main: true }, routed)}
      />
    </div>
  );
}

function MainStrip({ main, deviceChannels, level, playing }: { main: MixMainDto; deviceChannels: number; level: BusLevel | undefined; playing: boolean }): ReactElement {
  return (
    <div className="session-mixer-strip session-mixer-main" data-strip="main" aria-label="Main">
      <div className="session-mixer-name">Main</div>
      <Inserts inserts={main.inserts} owner={MAIN_OWNER} label="Main" />
      <div className="session-mixer-fader-row">
        <Fader label="Main fader" action="main-gain" gainDb={main.gainDb} />
        <Meter level={level} playing={playing} />
      </div>
      <div className="session-mixer-buttons">
        <Toggle label="Mute Main" text="M" action="main-mute" pressed={main.mute} tone="mute" />
      </div>
      <Select label="Main output" action="main-output" value={channelsToValue(main.output)} options={outputOptions(deviceChannels, {}, main.output)} />
    </div>
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function BounceControls({ state, canBounce }: { state: BounceState; canBounce: boolean }): ReactElement {
  const running = state.phase === 'running';
  return (
    <span className="session-mixer-bounce" role="group" aria-label="Bounce">
      <button type="button" className="session-mixer-btn" data-command="bounce" disabled={running || !canBounce} onClick={onControl}>Bounce</button>
      {running ? (
        <>
          <progress className="session-mixer-progress" max={1} value={state.fraction} aria-label="Bounce progress" />
          <button type="button" className="session-mixer-btn" data-command="cancel-bounce" onClick={onControl}>Cancel</button>
        </>
      ) : null}
      {state.phase === 'done' ? (
        <>
          <span className="session-mixer-status">{`Bounced ${plural(state.fileCount, 'file')}`}</span>
          <button type="button" className="session-mixer-link" data-command="reveal-bounce" onClick={onControl}>Show files</button>
        </>
      ) : null}
      {state.phase === 'cancelled' ? <span className="session-mixer-status">Bounce cancelled</span> : null}
      {state.phase === 'error' ? <span className="session-mixer-status session-mixer-status-error">{state.error}</span> : null}
    </span>
  );
}

export default function SessionMixerPanel(): ReactElement | null {
  const sc = useStoreShallow(useSoundcheckStore, (s) => ({ manifest: s.manifest, playing: s.playing, deviceChannels: s.deviceChannels }));
  const m = useStoreShallow(useSessionMixStore, (s) => ({
    mix: s.mix, enabled: s.enabled, error: s.error, warning: s.warning, bounceState: s.bounceState, busLevels: s.busLevels, collapsed: s.collapsed,
    insertPicker: s.insertPicker, plugins: s.plugins, pluginsLoading: s.pluginsLoading, pluginsError: s.pluginsError,
  }));
  if (!sc.manifest) return null;
  const mix = m.mix;
  const showStrips = mix !== null && m.enabled && !m.collapsed;
  const views = mix ? stripViews(mix, sc.manifest) : [];
  const pickerLabel = showStrips && m.insertPicker ? ownerLabel(m.insertPicker.owner, mix, views) : null;

  return (
    <section className="session-mixer" aria-label="Session mixer">
      <header className="session-mixer-bar">
        <button
          type="button" className="session-mixer-collapse" data-command="toggle-collapse" aria-expanded={!m.collapsed}
          aria-label={m.collapsed ? 'Show the mixer' : 'Hide the mixer'} onClick={onControl}
        >{m.collapsed ? '▸' : '▾'}</button>
        <span className="session-mixer-title">Mixer</span>
        {mix === null ? (
          <button type="button" className="session-mixer-btn" data-command="disable" onClick={onControl}>Start a fresh mix</button>
        ) : m.enabled ? (
          <>
            <button
              type="button" className="session-mixer-btn session-mixer-on" data-command="disable" aria-pressed="true" disabled={sc.playing}
              title={sc.playing ? 'Stop playback to turn the mixer off.' : 'Turn the mixer off and go back to Routing.'} onClick={onControl}
            >Mixer on</button>
            <span className="session-mixer-hint">{sc.playing ? 'Changes play live.' : 'Play to hear the mix.'}</span>
            <button type="button" className="session-mixer-btn" data-action="bus-add" data-kind="group" onClick={onControl}>+ Group</button>
            <button type="button" className="session-mixer-btn" data-action="bus-add" data-kind="aux" onClick={onControl}>+ Aux</button>
          </>
        ) : (
          <>
            <button type="button" className="session-mixer-btn" data-command="enable" onClick={onControl}>Mix this session</button>
            <span className="session-mixer-hint">Playback uses Routing. Turn the mixer on to set faders, groups, sends and outputs.</span>
          </>
        )}
        <BounceControls state={m.bounceState} canBounce={mix !== null} />
      </header>
      {m.error ? <p className="session-mixer-error" role="alert">{m.error}</p> : null}
      {m.warning ? <p className="session-mixer-warning">{m.warning}</p> : null}
      {showStrips && mixHasInserts(mix) ? <p className="session-mixer-inserts-note">{INSERTS_NOTE}</p> : null}
      {m.insertPicker && pickerLabel !== null ? (
        <InsertPicker picker={m.insertPicker} label={pickerLabel} plugins={m.plugins} loading={m.pluginsLoading} error={m.pluginsError} />
      ) : null}
      {showStrips ? (
        <div className="session-mixer-strips">
          {views.map((view) => (
            <TrackStrip key={view.strip.trackId} view={view} mix={mix} deviceChannels={sc.deviceChannels} soloActive={anySolo(mix)} />
          ))}
          <div className="session-mixer-divider" aria-hidden="true" />
          {mix.buses.map((bus) => (
            <BusStrip key={bus.id} bus={bus} deviceChannels={sc.deviceChannels} level={m.busLevels[bus.id]} playing={sc.playing} />
          ))}
          <MainStrip main={mix.main} deviceChannels={sc.deviceChannels} level={m.busLevels.main} playing={sc.playing} />
        </div>
      ) : null}
    </section>
  );
}
