// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import SessionMixerPanel from './SessionMixerPanel';
import { useSessionMixStore } from './stores/sessionMixStore';
import { useSoundcheckStore } from './stores/soundcheckStore';
import type { SessionMixDto } from '../../electron/ipc/api';

function mix(): SessionMixDto {
  return {
    version: 1,
    tracks: [
      {
        trackId: 't1', gainDb: -6, pan: -0.5, mute: true, solo: false, destination: 'group-1',
        sends: [{ busId: 'aux-1', levelDb: -12, timing: 'pre' }], inserts: [], directOut: [4],
      },
      { trackId: 't2', gainDb: -144, pan: 0, mute: false, solo: true, destination: 'main', sends: [], inserts: [], directOut: null },
      { trackId: 't3', gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null },
    ],
    buses: [
      { id: 'group-1', name: 'Drums', kind: 'group', gainDb: 0, mute: false, output: 'main', inserts: [], print: true },
      { id: 'aux-1', name: 'Verb', kind: 'aux', gainDb: -3, mute: true, output: [6, 7], inserts: [], print: false },
    ],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
}

const MANIFEST = {
  tracks: [
    { id: 't1', label: 'Kick', kind: 'mono' as const },
    { id: 't2', label: 'OH', kind: 'stereo' as const },
    { id: 't3', label: 'Snare', kind: 'mono' as const },
  ],
};

function render(): string {
  return renderToString(createElement(SessionMixerPanel));
}

beforeEach(() => {
  useSoundcheckStore.setState({ manifest: MANIFEST, sessionDir: '/rec/s', playing: false, deviceChannels: 8 });
  useSessionMixStore.setState({
    sessionDir: '/rec/s', mix: mix(), enabled: true, error: null, warning: null, collapsed: false, busLevels: {},
    bounceState: { phase: 'idle', fraction: 0, outDir: null, fileCount: 0, error: null },
  });
});

describe('SessionMixerPanel', () => {
  it('renders nothing without a loaded session', () => {
    useSoundcheckStore.setState({ manifest: null });
    expect(render()).toBe('');
  });

  it('mixer off: offers to mix the session and explains Routing still applies', () => {
    useSessionMixStore.setState({ enabled: false });
    const html = render();
    expect(html).toContain('data-command="enable"');
    expect(html).toContain('Mix this session');
    expect(html).toContain('Playback uses Routing');
    expect(html).not.toContain('session-mixer-strip');
  });

  it('renders one strip per track with fader, pan, mute/solo, destination and direct out', () => {
    const html = render();
    expect(html.match(/class="session-mixer-strip session-mixer-track/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Kick fader"');
    expect(html).toContain('-6.0');
    expect(html).toContain('L50');
    expect(html).toContain('-∞');
    expect(html).toMatch(/data-action="track-mute" data-track="t1"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/data-action="track-solo" data-track="t2"[^>]*aria-pressed="true"/);
    // Snare is silenced by OH's solo (solo-in-place) — shown, not hidden.
    expect(html).toMatch(/session-mixer-track[^"]*session-mixer-solo-muted"[^>]*data-strip="t3"/);
    expect(html).toMatch(/aria-label="Kick destination"[\s\S]*?<option value="group-1" selected="">Drums<\/option>/);
    expect(html).toMatch(/aria-label="Kick direct out"[\s\S]*?<option value="4" selected="">5<\/option>/);
    expect(html).toContain('>ST<');
  });

  it('lists sends with level and pre/post, and offers only unused auxes', () => {
    const html = render();
    expect(html).toMatch(/data-action="send-timing" data-track="t1" data-bus="aux-1"[^>]*aria-pressed="true"[^>]*>Pre</);
    expect(html).toContain('aria-label="Kick send to Verb level"');
    expect(html).toMatch(/aria-label="Add a send from OH"[\s\S]*?<option value="aux-1">Verb<\/option>/);
    expect(html).not.toContain('aria-label="Add a send from Kick"');
  });

  it('leaves an empty Inserts slot per strip for the native engine', () => {
    const html = render();
    expect(html.match(/class="session-mixer-inserts"/g)).toHaveLength(3 + 2 + 1);
    expect(html).toContain('Audio Unit inserts arrive with the native mix engine');
  });

  it('renders group and aux buses with rename, output, print and remove', () => {
    const html = render();
    expect(html).toMatch(/data-action="bus-name" data-bus="group-1"[^>]*value="Drums"/);
    expect(html).toMatch(/data-action="bus-print" data-bus="group-1"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/data-action="bus-mute" data-bus="aux-1"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/aria-label="Verb output"[\s\S]*?<option value="6-7" selected="">7-8<\/option>/);
    expect(html).toContain('data-action="bus-remove" data-bus="aux-1"');
    expect(html).toContain('data-action="bus-add" data-kind="group"');
    expect(html).toContain('data-action="bus-add" data-kind="aux"');
  });

  it('renders the main strip and its output picker', () => {
    const html = render();
    expect(html).toContain('aria-label="Main fader"');
    expect(html).toMatch(/aria-label="Main output"[\s\S]*?<option value="0-1" selected="">1-2<\/option>/);
  });

  it('turning the mixer off is locked while playing, and edits are said to play live', () => {
    useSoundcheckStore.setState({ playing: true });
    const html = render();
    expect(html).toMatch(/data-command="disable"[^>]*disabled=""/);
    expect(html).toContain('Changes play live');
  });

  it('shows bus meters while playing', () => {
    useSoundcheckStore.setState({ playing: true });
    useSessionMixStore.setState({ busLevels: { main: { peak: -30, clipping: false }, 'group-1': { peak: 0, clipping: true } } });
    const html = render();
    expect(html).toContain('height:50%');
    expect(html).toContain('session-mixer-meter-clip');
  });

  it('bounce: idle, running, done, cancelled and error', () => {
    expect(render()).toContain('data-command="bounce"');
    useSessionMixStore.setState({ bounceState: { phase: 'running', fraction: 0.25, outDir: null, fileCount: 0, error: null } });
    let html = render();
    expect(html).toContain('<progress');
    expect(html).toContain('value="0.25"');
    expect(html).toContain('data-command="cancel-bounce"');
    expect(html).toMatch(/data-command="bounce"[^>]*disabled=""/);
    useSessionMixStore.setState({ bounceState: { phase: 'done', fraction: 1, outDir: '/rec/s/bounces/x', fileCount: 2, error: null } });
    html = render();
    expect(html).toContain('Bounced 2 files');
    expect(html).toContain('data-command="reveal-bounce"');
    useSessionMixStore.setState({ bounceState: { phase: 'done', fraction: 1, outDir: '/o', fileCount: 1, error: null } });
    expect(render()).toContain('Bounced 1 file');
    useSessionMixStore.setState({ bounceState: { phase: 'cancelled', fraction: 0, outDir: null, fileCount: 0, error: null } });
    expect(render()).toContain('Bounce cancelled');
    useSessionMixStore.setState({ bounceState: { phase: 'error', fraction: 0, outDir: null, fileCount: 0, error: 'stem not found' } });
    expect(render()).toContain('stem not found');
  });

  it('shows errors and the inserts warning', () => {
    useSessionMixStore.setState({ error: 'Bus "x" does not exist', warning: 'Playback here skips them' });
    const html = render();
    expect(html).toContain('role="alert"');
    expect(html).toContain('Bus &quot;x&quot; does not exist');
    expect(html).toContain('Playback here skips them');
  });

  it('a mix that could not load offers to start over', () => {
    useSessionMixStore.setState({ mix: null, enabled: false, error: 'mix.json could not be read' });
    const html = render();
    expect(html).toContain('mix.json could not be read');
    expect(html).toContain('Start a fresh mix');
    expect(html).toContain('data-command="disable"');
  });

  it('collapsed: header only', () => {
    useSessionMixStore.setState({ collapsed: true });
    const html = render();
    expect(html).toMatch(/data-command="toggle-collapse"[^>]*aria-expanded="false"/);
    expect(html).not.toContain('session-mixer-strip');
  });
});
