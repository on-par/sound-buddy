// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { ALL_FEATURE_FLAGS_OFF, resolveFeatureFlags } from '../feature-flags';

// Record is behind the SOUND_BUDDY_FEATURES `record` flag; the suites below
// register the handlers with it on. 'record behind its flag' covers off.
const RECORD_ON = resolveFeatureFlags({ SOUND_BUDDY_FEATURES: 'record' });

// registerRecordTakeHandlers wires every channel into this map so a test can
// invoke a single handler directly without a live ipcMain (same pattern as
// measurement-source.test.ts).
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { isPackaged: false },
}));
const logWarnMock = vi.fn();
vi.mock('../logger', () => ({ log: vi.fn(), logWarn: (...a: unknown[]) => logWarnMock(...a), logError: vi.fn() }));
const isEntitledMock = vi.fn();
vi.mock('../license', () => ({ isEntitled: (...a: unknown[]) => isEntitledMock(...a) }));
// The configured recording folder (settings.storageDir or the platform
// default) and the platform default itself, driven per test.
const defaultRecordDirMock = vi.fn();
const PLATFORM_DEFAULT_DIR = '/fake/Music/Sound Buddy';
vi.mock('./shared', () => ({
  pythonBin: () => 'python3',
  childEnv: () => ({}),
  STREAM_SCRIPT: '/fake/stream.py',
  PLAYBACK_SCRIPT: '/fake/playback.py',
  defaultRecordDir: () => defaultRecordDirMock(),
  platformDefaultStorageDir: () => PLATFORM_DEFAULT_DIR,
}));
// The TCC gate and the take-folder naming are live-capture.ts's (reused, not
// duplicated) — mock them so this suite drives granted/blocked and a fixed
// folder without an Electron sandbox.
const ensureMicrophoneAccessMock = vi.fn();
const buildSessionDirMock = vi.fn();
vi.mock('./live-capture', () => ({
  ensureMicrophoneAccess: (...a: unknown[]) => ensureMicrophoneAccessMock(...a),
  buildSessionDir: (...a: unknown[]) => buildSessionDirMock(...a),
}));
const spawnMock = vi.fn();
vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  ChildProcess: class {},
}));
// The REAL buildStreamArgs, so the asserted argv is what stream.py receives.
vi.mock('./engine-loader', async () => {
  const { buildStreamArgs } = await vi.importActual<typeof import('@sound-buddy/audio-engine/dist/stream/index.js')>(
    '@sound-buddy/audio-engine/dist/stream/index.js',
  );
  const { readNdjsonLines } = await vi.importActual<typeof import('@sound-buddy/audio-engine/dist/ndjson.js')>(
    '@sound-buddy/audio-engine/dist/ndjson.js',
  );
  const { buildPlaybackArgs } = await vi.importActual<typeof import('@sound-buddy/audio-engine/dist/playback/index.js')>(
    '@sound-buddy/audio-engine/dist/playback/index.js',
  );
  return {
    loadEngineParsers: () => ({ buildStreamArgs, buildPlaybackArgs }),
    loadEngineUtils: () => ({ readNdjsonLines }),
  };
});

/** A stand-in for a spawned stream.py child that exits on SIGTERM. */
function fakeProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const stdin = new EventEmitter() as EventEmitter & { write: ReturnType<typeof vi.fn> };
  stdin.write = vi.fn();
  proc.stdin = stdin;
  proc.kill = vi.fn(() => {
    queueMicrotask(() => proc.emit('close', 0, null));
    return true;
  });
  return proc;
}

type Handler = (...args: unknown[]) => Promise<Record<string, unknown>>;

const OPTS = {
  main: { device: '3', channels: '0-1' },
  measurement: { device: '5', channels: '0' },
  windowSecs: 5,
  intervalSecs: 0.1,
};

const sender = { send: vi.fn(), isDestroyed: () => false };

function startTake(opts: Record<string, unknown> = OPTS) {
  return (handlers.get('start-record-take') as Handler)({ sender }, opts);
}

function stopTake() {
  return (handlers.get('stop-record-take') as Handler)();
}

// What stream.py leaves in a finalized --session-dir: stems + session.json.
function writeFinalizedSession(dir: string, stem: string, more: string[] = [], sampleRate = 48000) {
  fs.mkdirSync(dir, { recursive: true });
  const stems = [stem, ...more];
  for (const f of stems) fs.writeFileSync(path.join(dir, f), 'RIFF');
  fs.writeFileSync(
    path.join(dir, 'session.json'),
    JSON.stringify({
      name: path.basename(dir),
      createdAt: '2026-11-29T15:00:00Z',
      sampleRate,
      tracks: stems.map((f, i) => ({ id: `t${i + 1}`, label: f.replace(/\.wav$/, ''), kind: 'mono', sourceChannels: [i], file: f, frames: 4800 })),
    }),
  );
}

function readTakeManifest(dir: string) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')) as {
    name: string;
    sampleRate: number;
    tracks: { label: string; kind: string; file: string }[];
  };
}

const ARMED = [
  { device: '7', channels: '2', label: 'Kick' },
  { device: '7', channels: '4-5', label: 'Keys' },
  { device: '9', channels: '0', label: 'Pastor' },
];

function startPlayback(dir: unknown = takeDir) {
  return (handlers.get('start-take-playback') as Handler)({ sender }, dir);
}

function stopPlayback() {
  return (handlers.get('stop-take-playback') as Handler)();
}

type RecordTake = typeof import('./record-take');
let mod: RecordTake;
let tmp: string;
let takeDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  handlers.clear();
  vi.resetModules();
  mod = await import('./record-take');
  mod.registerRecordTakeHandlers(() => RECORD_ON);
  isEntitledMock.mockReturnValue(true);
  ensureMicrophoneAccessMock.mockResolvedValue('granted');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'record-take-'));
  takeDir = path.join(tmp, 'sound-buddy-20261004-101500-000');
  buildSessionDirMock.mockReturnValue(takeDir);
  defaultRecordDirMock.mockReturnValue('/configured');
  spawnMock.mockImplementation(() => fakeProc());
});

// What start-record-take returns on success: the parent folder the take is
// written to, and whether that is the fallback default.
function started(over: Record<string, unknown> = {}) {
  return { success: true, recordDir: path.dirname(takeDir), usedDefaultDir: false, ...over };
}

/** An fs error the way Node throws it: a message holding the path, plus a code. */
function fsError(code: string, p: string) {
  return Object.assign(new Error(`${code}: permission denied, mkdir '${p}'`), { code });
}

describe('sourceStreamOptions (#1648)', () => {
  it('records ONE stem for the source into its own session folder, labeled by source', () => {
    expect(mod.sourceStreamOptions({ device: '3', channels: '0-1' }, '/t/main', 'Main', 5, 0.1)).toEqual({
      device: '3',
      windowSecs: 5,
      intervalSecs: 0.1,
      channels: ['0-1'],
      sessionDir: '/t/main',
      armTokens: ['0-1'],
      labels: ['Main'],
    });
  });
});

describe('stemFromManifest (#1648)', () => {
  it('resolves the first track file of a finalized session to an absolute path', () => {
    writeFinalizedSession(path.join(tmp, 'main'), '01-main.wav');
    expect(mod.stemFromManifest(path.join(tmp, 'main'), (p) => fs.readFileSync(p, 'utf8')))
      .toBe(path.join(tmp, 'main', '01-main.wav'));
  });

  it('is null when no session.json was written', () => {
    expect(mod.stemFromManifest(path.join(tmp, 'nothing'), (p) => fs.readFileSync(p, 'utf8'))).toBeNull();
  });

  it('is null for a manifest with no tracks', () => {
    expect(mod.stemFromManifest('/x', () => JSON.stringify({ tracks: [] }))).toBeNull();
  });

  it('is null for a malformed manifest', () => {
    expect(mod.stemFromManifest('/x', () => '{not json')).toBeNull();
  });
});

describe('record behind its flag', () => {
  function registerWith(flags: typeof RECORD_ON) {
    handlers.clear();
    mod.registerRecordTakeHandlers(() => flags);
  }

  it('refuses start-record-take with the record flag off, before the license, mic or folder', async () => {
    registerWith(ALL_FEATURE_FLAGS_OFF);

    expect(await startTake()).toEqual({ success: false, error: mod.RECORD_FLAG_OFF_ERROR });
    expect(isEntitledMock).not.toHaveBeenCalled();
    expect(ensureMicrophoneAccessMock).not.toHaveBeenCalled();
    expect(buildSessionDirMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses start-take-playback with the record flag off, without spawning', async () => {
    registerWith(ALL_FEATURE_FLAGS_OFF);
    fs.mkdirSync(takeDir, { recursive: true });
    fs.writeFileSync(path.join(takeDir, 'session.json'), JSON.stringify({ sampleRate: 48000, tracks: [] }));

    expect(await startPlayback()).toEqual({ success: false, error: mod.RECORD_FLAG_OFF_ERROR });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('keeps stop-record-take and stop-take-playback harmless no-ops with the flag off', async () => {
    registerWith(ALL_FEATURE_FLAGS_OFF);

    expect(await stopTake()).toMatchObject({ success: true, takeDir: null });
    expect(await stopPlayback()).toEqual({ success: true });
  });

  it('reads the flag per call, so it follows the injected source', async () => {
    let flags = ALL_FEATURE_FLAGS_OFF;
    handlers.clear();
    mod.registerRecordTakeHandlers(() => flags);
    expect((await startTake()).success).toBe(false);
    flags = RECORD_ON;
    expect(await startTake()).toEqual(started());
  });

  it('defaults to SOUND_BUDDY_FEATURES from the environment', async () => {
    vi.stubEnv('SOUND_BUDDY_FEATURES', '');
    try {
      handlers.clear();
      mod.registerRecordTakeHandlers();
      expect(await startTake()).toEqual({ success: false, error: mod.RECORD_FLAG_OFF_ERROR });
      vi.stubEnv('SOUND_BUDDY_FEATURES', 'record');
      expect(await startTake()).toEqual(started());
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('start-record-take handler (#1648)', () => {
  it('blocks when not entitled, without spawning', async () => {
    isEntitledMock.mockReturnValue(false);

    expect(await startTake()).toEqual({ success: false, error: mod.NOT_ENTITLED_ERROR });
    expect(isEntitledMock).toHaveBeenCalledWith('live-monitoring');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('blocks with an actionable error when mic access is not granted, without spawning', async () => {
    ensureMicrophoneAccessMock.mockResolvedValue('denied');

    const result = await startTake();

    expect(result).toMatchObject({ success: false, micAccess: 'denied' });
    expect(result.error).toBe(mod.MIC_DENIED_ERROR);
    expect(ensureMicrophoneAccessMock).toHaveBeenCalledWith(true);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('records into the configured folder (storageDir) when the renderer passes none, and says so', async () => {
    expect(await startTake()).toEqual(started({ usedDefaultDir: false }));
    expect(buildSessionDirMock.mock.calls).toEqual([['/configured']]);
  });

  it('falls back to the platform default when the configured folder cannot be created', async () => {
    const defaultTake = path.join(tmp, 'default', 'sound-buddy-20261004-101500-000');
    buildSessionDirMock.mockImplementation((dir: string) => {
      if (dir === '/Volumes/Gone/Recordings') throw fsError('ENOENT', dir);
      return defaultTake;
    });

    const result = await startTake({ ...OPTS, recordDir: '/Volumes/Gone/Recordings' });

    expect(result).toEqual({ success: true, recordDir: path.dirname(defaultTake), usedDefaultDir: true });
    expect(buildSessionDirMock.mock.calls).toEqual([['/Volumes/Gone/Recordings'], [PLATFORM_DEFAULT_DIR]]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0][1]).toContain(path.join(defaultTake, 'main'));
  });

  it('logs the fallback once with an identifier and the error code, never the path', async () => {
    buildSessionDirMock.mockImplementationOnce((dir: string) => { throw fsError('EACCES', dir); });

    await startTake({ ...OPTS, recordDir: '/Users/someone/Private' });

    expect(logWarnMock).toHaveBeenCalledTimes(1);
    const line = String(logWarnMock.mock.calls[0][0]);
    expect(line).toMatch(/^start-record-take/);
    expect(line).toContain('EACCES');
    expect(line).not.toContain('/Users/someone/Private');
  });

  it('falls back from the configured storageDir as well', async () => {
    buildSessionDirMock.mockImplementationOnce((dir: string) => { throw fsError('EACCES', dir); });

    expect((await startTake()).usedDefaultDir).toBe(true);
    expect(buildSessionDirMock.mock.calls).toEqual([['/configured'], [PLATFORM_DEFAULT_DIR]]);
  });

  it('reports a recording folder it cannot prepare when the default fails too, without spawning', async () => {
    buildSessionDirMock.mockImplementation((dir: string) => { throw fsError('EACCES', dir); });

    const result = await startTake({ ...OPTS, recordDir: '/Users/someone/Private' });

    expect(result).toEqual({ success: false, error: mod.RECORD_FOLDER_ERROR });
    expect(spawnMock).not.toHaveBeenCalled();
    for (const [line] of logWarnMock.mock.calls) {
      expect(String(line)).toContain('EACCES');
      expect(String(line)).not.toContain('/Users/someone');
    }
    // The slot stays free: a later start is not refused as busy.
    buildSessionDirMock.mockReturnValue(takeDir);
    expect((await startTake()).success).toBe(true);
  });

  it('does not retry the same folder when the configured folder already is the platform default', async () => {
    defaultRecordDirMock.mockReturnValue(PLATFORM_DEFAULT_DIR);
    buildSessionDirMock.mockImplementation((dir: string) => { throw fsError('EROFS', dir); });

    expect(await startTake()).toEqual({ success: false, error: mod.RECORD_FOLDER_ERROR });
    expect(buildSessionDirMock).toHaveBeenCalledTimes(1);
    expect(logWarnMock).toHaveBeenCalledTimes(1);
  });

  it('logs an unknown code for a non fs error', async () => {
    buildSessionDirMock.mockImplementation(() => { throw 'boom'; });

    await startTake();

    expect(String(logWarnMock.mock.calls[0][0])).toContain(mod.UNKNOWN_ERROR_CODE);
  });

  it('spawns exactly two record processes — Main into <take>/main, Measurement into <take>/measurement', async () => {
    const result = await startTake({ ...OPTS, recordDir: '/chosen' });

    expect(result).toEqual(started());
    expect(buildSessionDirMock).toHaveBeenCalledWith('/chosen');
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0][1]).toEqual([
      '/fake/stream.py', '3', '5', '0-1', '--interval', '0.1',
      '--session-dir', path.join(takeDir, 'main'), '--arm', '0-1', '--labels', '["Main"]',
    ]);
    expect(spawnMock.mock.calls[1][1]).toEqual([
      '/fake/stream.py', '5', '5', '0', '--interval', '0.1',
      '--session-dir', path.join(takeDir, 'measurement'), '--arm', '0', '--labels', '["Measurement"]',
    ]);
  });

  it('never forwards the record processes\' meter ticks to the renderer (the Live RTA has its own stream)', async () => {
    await startTake();
    const main = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;

    main.stdout.emit('data', Buffer.from('{"type":"meter","channels":[]}\n'));
    await new Promise((r) => setTimeout(r, 0));

    expect(sender.send).not.toHaveBeenCalled();
  });

  it('logs a source whose stream.py dies before Stop', async () => {
    await startTake();
    const measurement = spawnMock.mock.results[1].value as ReturnType<typeof fakeProc>;

    measurement.emit('close', 1, null);

    expect(logWarnMock).toHaveBeenCalledWith('record-take:measurement: stream.py ended before Stop (code 1)');
  });

  it('refuses a second take while one is recording', async () => {
    await startTake();

    expect(await startTake()).toEqual({
      success: false,
      error: mod.BUSY_ERROR,
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('stop-record-take handler (#1648)', () => {
  it('stops both processes and hands back the take folder with both stems', async () => {
    await startTake();
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    writeFinalizedSession(path.join(takeDir, 'measurement'), '01-measurement.wav');

    const result = await stopTake();

    expect(result).toEqual({
      success: true,
      takeDir,
      files: {
        main: path.join(takeDir, 'main', '01-main.wav'),
        measurement: path.join(takeDir, 'measurement', '01-measurement.wav'),
      },
      armed: [],
      playable: true,
      playbackSkipped: [],
    });
    for (const call of spawnMock.mock.results) expect(call.value.kill).toHaveBeenCalled();
  });

  it('keeps the take when only one source finalized, nulling the other', async () => {
    await startTake();
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');

    const result = await stopTake();

    expect(result).toEqual({
      success: true,
      takeDir,
      files: { main: path.join(takeDir, 'main', '01-main.wav'), measurement: null },
      armed: [],
      playable: true,
      playbackSkipped: [],
    });
  });

  it('offers no take folder when neither source wrote a stem', async () => {
    await startTake();

    expect(await stopTake()).toEqual({
      success: true, takeDir: null, files: { main: null, measurement: null }, armed: [], playable: false, playbackSkipped: [],
    });
  });

  it('is a no-op success when nothing is recording', async () => {
    expect(await stopTake()).toEqual({
      success: true, takeDir: null, files: { main: null, measurement: null }, armed: [], playable: false, playbackSkipped: [],
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('frees the slot so a new take can start after stop', async () => {
    await startTake();
    await stopTake();

    expect(await startTake()).toEqual(started());
    expect(spawnMock).toHaveBeenCalledTimes(4);
  });
});

describe('groupInputsByDevice (#1844)', () => {
  it('groups armed inputs by device in first-seen order, keeping channel order', () => {
    expect(mod.groupInputsByDevice(ARMED)).toEqual([
      { device: '7', inputs: [ARMED[0], ARMED[1]] },
      { device: '9', inputs: [ARMED[2]] },
    ]);
  });

  it('drops a repeat of the same device + channel token', () => {
    expect(mod.groupInputsByDevice([ARMED[0], { ...ARMED[0], label: 'Kick again' }])).toEqual([
      { device: '7', inputs: [ARMED[0]] },
    ]);
  });

  it('treats a missing device as the system default input', () => {
    expect(mod.groupInputsByDevice([{ channels: '0', label: 'Mic' }])).toEqual([
      { device: '', inputs: [{ channels: '0', label: 'Mic' }] },
    ]);
  });

  it('is empty for no inputs', () => {
    expect(mod.groupInputsByDevice([])).toEqual([]);
  });
});

describe('stemsFromManifest (#1844)', () => {
  it('resolves every track of a finalized session to absolute paths', () => {
    writeFinalizedSession(path.join(tmp, 'inputs-1'), '01-kick.wav', ['02-keys.wav']);
    expect(mod.stemsFromManifest(path.join(tmp, 'inputs-1'), (p) => fs.readFileSync(p, 'utf8'))).toEqual([
      path.join(tmp, 'inputs-1', '01-kick.wav'),
      path.join(tmp, 'inputs-1', '02-keys.wav'),
    ]);
  });

  it('is empty when no manifest was written or it is malformed', () => {
    expect(mod.stemsFromManifest(path.join(tmp, 'none'), (p) => fs.readFileSync(p, 'utf8'))).toEqual([]);
    expect(mod.stemsFromManifest('/x', () => '{bad')).toEqual([]);
  });

  it('is empty for a manifest with no tracks list', () => {
    expect(mod.stemsFromManifest('/x', () => JSON.stringify({}))).toEqual([]);
  });

  it('skips tracks without a file name', () => {
    expect(mod.stemsFromManifest('/x', () => JSON.stringify({ tracks: [{ file: '' }, {}, { file: 'a.wav' }] }))).toEqual([
      path.join('/x', 'a.wav'),
    ]);
  });
});

describe('buildTakeManifest (#1844)', () => {
  const part = (subdir: string, sampleRate: number, labels: string[], kind = 'mono') => ({
    subdir,
    manifest: {
      createdAt: '2026-11-29T15:00:00Z',
      sampleRate,
      tracks: labels.map((label, i) => ({ id: `t${i + 1}`, label, kind, file: `0${i + 1}-${label}.wav`, frames: 10 })),
    },
  });

  it('merges every part into one take manifest with take-relative stem paths', () => {
    const { manifest, skipped } = mod.buildTakeManifest('take-1', [part('main', 48000, ['Main'], 'stereo'), part('inputs-1', 48000, ['Kick', 'Keys'])]);
    expect(skipped).toEqual([]);
    expect(manifest).toEqual({
      name: 'take-1',
      createdAt: '2026-11-29T15:00:00Z',
      sampleRate: 48000,
      tracks: [
        { id: 't1', label: 'Main', kind: 'stereo', file: path.join('main', '01-Main.wav'), frames: 10 },
        { id: 't2', label: 'Kick', kind: 'mono', file: path.join('inputs-1', '01-Kick.wav'), frames: 10 },
        { id: 't3', label: 'Keys', kind: 'mono', file: path.join('inputs-1', '02-Keys.wav'), frames: 10 },
      ],
    });
  });

  it('leaves out (and names) stems at a different sample rate than the first', () => {
    const { manifest, skipped } = mod.buildTakeManifest('t', [part('main', 48000, ['Main']), part('measurement', 44100, ['Measurement'])]);
    expect(manifest?.tracks.map((t) => t.label)).toEqual(['Main']);
    expect(skipped).toEqual(['Measurement']);
  });

  it('ignores a part with no usable manifest', () => {
    const { manifest } = mod.buildTakeManifest('t', [
      { subdir: 'main', manifest: null },
      { subdir: 'measurement', manifest: { sampleRate: 'x', tracks: [] } },
      { subdir: 'odd', manifest: { sampleRate: 48000, tracks: [{ label: 'x', kind: 'weird', file: 'a.wav' }, { kind: 'mono', file: 'b.wav' }] } },
      part('inputs-1', 48000, ['Kick']),
    ]);
    expect(manifest?.tracks.map((t) => t.label)).toEqual(['Kick']);
  });

  it('tolerates a part without createdAt or per-track frames', () => {
    const { manifest } = mod.buildTakeManifest('t', [
      { subdir: 'main', manifest: { sampleRate: 44100, tracks: [{ label: 'Main', kind: 'mono', file: '01-main.wav' }] } },
    ]);
    expect(manifest).toEqual({
      name: 't',
      sampleRate: 44100,
      tracks: [{ id: 't1', label: 'Main', kind: 'mono', file: path.join('main', '01-main.wav') }],
    });
  });

  it('is null when no part holds a track', () => {
    expect(mod.buildTakeManifest('t', [{ subdir: 'main', manifest: null }])).toEqual({ manifest: null, skipped: [] });
  });
});

describe('start-record-take with armed inputs (#1844)', () => {
  it('records Main + Measurement plus one process per armed device into <take>/inputs-<n>', async () => {
    expect(await startTake({ ...OPTS, armed: ARMED })).toEqual(started());

    expect(spawnMock).toHaveBeenCalledTimes(4);
    expect(spawnMock.mock.calls[2][1]).toEqual([
      '/fake/stream.py', '7', '5', '2,4-5', '--interval', '0.1',
      '--session-dir', path.join(takeDir, 'inputs-1'), '--arm', '2,4-5', '--labels', '["Kick","Keys"]',
    ]);
    expect(spawnMock.mock.calls[3][1]).toEqual([
      '/fake/stream.py', '9', '5', '0', '--interval', '0.1',
      '--session-dir', path.join(takeDir, 'inputs-2'), '--arm', '0', '--labels', '["Pastor"]',
    ]);
  });

  it('records all 32 inputs of a 32-input device (Dante) as 32 mono stems in one process', async () => {
    const DANTE_INPUTS = 32;
    const armed = Array.from({ length: DANTE_INPUTS }, (_, i) => ({ device: '4', channels: String(i), label: `Track ${i + 1}` }));
    expect(await startTake({ ...OPTS, armed })).toEqual(started());

    expect(spawnMock).toHaveBeenCalledTimes(3);
    const argv = spawnMock.mock.calls[2][1] as string[];
    const tokens = armed.map((a) => a.channels).join(',');
    expect(argv[argv.indexOf('--arm') + 1]).toBe(tokens);
    expect(JSON.parse(argv[argv.indexOf('--labels') + 1])).toEqual(armed.map((a) => a.label));
  });

  it('never adds a monitor output to a record process', async () => {
    await startTake({ ...OPTS, armed: ARMED });
    for (const call of spawnMock.mock.calls) expect(call[1]).not.toContain('--monitor-out');
  });

  it('an empty armed list is the plain Main + Measurement take', async () => {
    await startTake({ ...OPTS, armed: [] });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('stops a running take playback before recording (playback never overlaps a take)', async () => {
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    fs.writeFileSync(path.join(takeDir, 'session.json'), JSON.stringify({ sampleRate: 48000, tracks: [] }));
    await startPlayback();
    const player = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;

    await startTake();

    expect(player.kill).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });
});

describe('stop-record-take with armed inputs (#1844)', () => {
  it('returns the armed stems and writes a take-level session.json covering every stem', async () => {
    await startTake({ ...OPTS, armed: ARMED });
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    writeFinalizedSession(path.join(takeDir, 'measurement'), '01-measurement.wav');
    writeFinalizedSession(path.join(takeDir, 'inputs-1'), '01-kick.wav', ['02-keys.wav']);
    writeFinalizedSession(path.join(takeDir, 'inputs-2'), '01-pastor.wav');

    const result = await stopTake();

    expect(result).toMatchObject({
      success: true,
      takeDir,
      armed: [
        path.join(takeDir, 'inputs-1', '01-kick.wav'),
        path.join(takeDir, 'inputs-1', '02-keys.wav'),
        path.join(takeDir, 'inputs-2', '01-pastor.wav'),
      ],
      playable: true,
      playbackSkipped: [],
    });
    expect(readTakeManifest(takeDir).tracks.map((t) => t.file)).toEqual([
      path.join('main', '01-main.wav'),
      path.join('measurement', '01-measurement.wav'),
      path.join('inputs-1', '01-kick.wav'),
      path.join('inputs-1', '02-keys.wav'),
      path.join('inputs-2', '01-pastor.wav'),
    ]);
    for (const call of spawnMock.mock.results) expect(call.value.kill).toHaveBeenCalled();
  });

  it('keeps a take where only an armed input wrote audio', async () => {
    await startTake({ ...OPTS, armed: [ARMED[2]] });
    writeFinalizedSession(path.join(takeDir, 'inputs-1'), '01-pastor.wav');

    const result = await stopTake();

    expect(result).toMatchObject({ takeDir, files: { main: null, measurement: null }, playable: true });
  });

  it('reports stems left out of playback for a different sample rate', async () => {
    await startTake({ ...OPTS, armed: [ARMED[2]] });
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    writeFinalizedSession(path.join(takeDir, 'inputs-1'), '01-pastor.wav', [], 44100);

    expect(await stopTake()).toMatchObject({ playable: true, playbackSkipped: ['01-pastor'] });
  });

  it('keeps a take whose stems carry no sample rate, but cannot play it', async () => {
    await startTake();
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    fs.writeFileSync(path.join(takeDir, 'main', 'session.json'), JSON.stringify({ tracks: [{ file: '01-main.wav' }] }));

    expect(await stopTake()).toMatchObject({ takeDir, files: { main: path.join(takeDir, 'main', '01-main.wav') }, playable: false });
    expect(fs.existsSync(path.join(takeDir, 'session.json'))).toBe(false);
  });

  it('logs an armed device whose stream.py dies before Stop', async () => {
    await startTake({ ...OPTS, armed: [ARMED[2]] });
    const armed = spawnMock.mock.results[2].value as ReturnType<typeof fakeProc>;

    armed.emit('close', 1, null);

    expect(logWarnMock).toHaveBeenCalledWith('record-take:inputs-1: stream.py ended before Stop (code 1)');
  });

  it('is not playable when the take-level session.json cannot be written', async () => {
    await startTake();
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    fs.mkdirSync(path.join(takeDir, 'session.json'));

    expect(await stopTake()).toMatchObject({ takeDir, playable: false });
  });
});

describe('Print processed mix (ADR-0174)', () => {
  const MIX = {
    version: 1,
    tracks: ['t1', 't2'].map((trackId) => ({
      trackId, gainDb: 0, pan: 0, mute: false, solo: false, destination: 'main', sends: [], inserts: [], directOut: null,
    })),
    buses: [],
    main: { gainDb: 0, mute: false, output: [0, 1], inserts: [] },
  };
  const PRINT = { deviceName: 'M32 Card', mix: MIX, playOut: true };
  const STARTED_EVENT = {
    type: 'started', device: 'M32 Card', sampleRate: 48000, bufferFrames: 256, playOut: true, stems: [], prints: [],
    latency: { inputMs: 6, outputMs: 6, pluginMs: 0, roundTripMs: 12 },
  } as const;

  function fakeRunner(result: { success: true } | { success: false; error: string } = { success: true }) {
    let running = false;
    const runner = {
      isRunning: () => running,
      start: vi.fn(async (_opts: unknown, onEvent: (e: unknown) => void) => {
        if (result.success) {
          running = true;
          onEvent(STARTED_EVENT);
        }
        return result;
      }),
      stop: vi.fn(async () => {
        running = false;
        return {
          stopped: {
            type: 'stopped', stems: [], prints: [{ id: 'main', path: path.join(takeDir, 'print', 'main.wav') }],
            sessionJson: '', frames: 1, seconds: 1, xruns: { overloads: 0, renderErrors: 0, droppedFrames: 0 },
            load: { average: 0, peak: 0 }, cpuPercent: 0,
          },
        };
      }),
      setMix: vi.fn(),
    };
    handlers.clear();
    mod.registerRecordTakeHandlers(() => RECORD_ON, runner as never);
    return runner;
  }

  it('records the armed tracks with the native live engine instead of stream.py', async () => {
    const runner = fakeRunner();
    const armed = ARMED.slice(0, 2);

    expect(await startTake({ ...OPTS, armed, print: PRINT })).toEqual(started());

    expect(spawnMock).toHaveBeenCalledTimes(2); // Main + Measurement only
    expect(runner.start).toHaveBeenCalledWith({
      sessionDir: path.join(takeDir, 'inputs-1'),
      printDir: path.join(takeDir, 'print'),
      mixPath: path.join(takeDir, 'print', 'mix.json'),
      tokens: ['2', '4-5'],
      labels: ['Kick', 'Keys'],
      deviceName: 'M32 Card',
      playOut: true,
      meterIntervalSecs: 0.1,
    }, expect.any(Function));
    expect(JSON.parse(fs.readFileSync(path.join(takeDir, 'print', 'mix.json'), 'utf8'))).toEqual(MIX);
    expect(sender.send).toHaveBeenCalledWith('record-print-event', STARTED_EVENT);
  });

  it('returns the dry stems and the print on Stop, and the take still plays back', async () => {
    const runner = fakeRunner();
    await startTake({ ...OPTS, armed: ARMED.slice(0, 2), print: PRINT });
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    writeFinalizedSession(path.join(takeDir, 'inputs-1'), '01-kick.wav', ['02-keys.wav']);

    const result = await stopTake();

    expect(runner.stop).toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      armed: [path.join(takeDir, 'inputs-1', '01-kick.wav'), path.join(takeDir, 'inputs-1', '02-keys.wav')],
      prints: [path.join(takeDir, 'print', 'main.wav')],
      playable: true,
    });
    expect(readTakeManifest(takeDir).tracks.map((t) => t.file)).not.toContain(path.join('print', 'main.wav'));
  });

  it('refuses a print across two interfaces, without tracks, or with a mix for other tracks', async () => {
    const runner = fakeRunner();
    expect(await startTake({ ...OPTS, armed: ARMED, print: { ...PRINT, mix: { ...MIX, tracks: [...MIX.tracks, { ...MIX.tracks[0], trackId: 't3' }] } } }))
      .toEqual({ success: false, error: mod.PRINT_ONE_DEVICE_ERROR });
    expect(await startTake({ ...OPTS, print: PRINT })).toEqual({ success: false, error: mod.PRINT_NO_TRACKS_ERROR });
    expect(await startTake({ ...OPTS, armed: [ARMED[2]], print: PRINT }))
      .toEqual({ success: false, error: expect.stringMatching(/2 track strips but 1 track is armed/) });
    expect(await startTake({ ...OPTS, armed: [ARMED[2]], print: { ...PRINT, deviceName: '' } }))
      .toEqual({ success: false, error: mod.PRINT_DEVICE_ERROR });
    expect(runner.start).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(buildSessionDirMock).not.toHaveBeenCalled();
  });

  it('returns the engine error and records nothing when the print cannot start', async () => {
    const runner = fakeRunner({ success: false, error: 'The input "M32 Card" is not connected — connect it.' });

    expect(await startTake({ ...OPTS, armed: ARMED.slice(0, 2), print: PRINT }))
      .toEqual({ success: false, error: 'The input "M32 Card" is not connected — connect it.' });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(takeDir, 'print'))).toBe(false);
    expect(fs.existsSync(takeDir)).toBe(false);
    // Not stuck busy: the next press can record dry.
    expect(await startTake({ ...OPTS, armed: ARMED.slice(0, 2) })).toEqual(started());
    expect(runner.start).toHaveBeenCalledTimes(1);
  });

  it('changes nothing when Print is off', async () => {
    const runner = fakeRunner();
    await startTake({ ...OPTS, armed: ARMED.slice(0, 2) });
    expect(runner.start).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(await stopTake()).not.toHaveProperty('prints', expect.anything());
    expect(runner.stop).toHaveBeenCalledTimes(0);
  });
});

describe('take playback (#1844)', () => {
  function writePlayableTake() {
    writeFinalizedSession(path.join(takeDir, 'main'), '01-main.wav');
    fs.writeFileSync(path.join(takeDir, 'session.json'), JSON.stringify({ sampleRate: 48000, tracks: [] }));
  }

  it('plays the whole take from the start, folded to the stereo master on the default output', async () => {
    writePlayableTake();

    expect(await startPlayback()).toEqual({ success: true });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0][1]).toEqual(['/fake/playback.py', takeDir, '--master']);
  });

  it('forwards progress, end and errors on take-playback-event', async () => {
    writePlayableTake();
    await startPlayback();
    const player = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;

    player.stdout.emit('data', Buffer.from('{"type":"progress","elapsed":1,"duration":4}\n{"type":"level","tracks":[]}\n{"type":"ended"}\n{"error":"boom"}\n'));
    await new Promise((r) => setTimeout(r, 0));
    player.emit('close', 1, null);

    expect(sender.send.mock.calls).toEqual([
      ['take-playback-event', { type: 'progress', elapsed: 1, duration: 4 }],
      ['take-playback-event', { type: 'ended' }],
      ['take-playback-event', { type: 'error', error: 'boom' }],
      ['take-playback-event', { type: 'error', error: mod.PLAYBACK_DIED_ERROR }],
    ]);
    expect(logWarnMock).toHaveBeenCalledWith('take-playback: playback.py ended before Stop (code 1)');
  });

  it('reports a clean end of the child as ended', async () => {
    writePlayableTake();
    await startPlayback();
    const player = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;

    player.emit('close', 0, null);

    expect(sender.send).toHaveBeenCalledWith('take-playback-event', { type: 'ended' });
  });

  it('does not send to a destroyed window', async () => {
    writePlayableTake();
    const gone = { send: vi.fn(), isDestroyed: () => true };
    await (handlers.get('start-take-playback') as Handler)({ sender: gone }, takeDir);
    const player = spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>;

    player.stdout.emit('data', Buffer.from('{"type":"ended"}\n'));
    await new Promise((r) => setTimeout(r, 0));
    player.emit('close', 0, null);

    expect(gone.send).not.toHaveBeenCalled();
  });

  it('pressing Play again restarts from the start (the old child is stopped)', async () => {
    writePlayableTake();
    await startPlayback();
    await startPlayback();

    expect((spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>).kill).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('refuses while a take is recording — playback never starts or stops a recording', async () => {
    writePlayableTake();
    await startTake();

    expect(await startPlayback()).toEqual({
      success: false,
      error: mod.PLAYBACK_BUSY_ERROR,
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('requires Pro', async () => {
    writePlayableTake();
    isEntitledMock.mockReturnValue(false);

    expect(await startPlayback()).toEqual({ success: false, error: mod.PLAYBACK_NOT_ENTITLED_ERROR });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses a folder without a take-level session.json', async () => {
    const result = await startPlayback(path.join(tmp, 'nope'));
    expect(result.success).toBe(false);
    expect(result.error).toBe(mod.PLAYBACK_NO_TAKE_ERROR);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses a missing path', async () => {
    expect((await startPlayback('')).success).toBe(false);
    expect((await startPlayback(42)).success).toBe(false);
  });

  it('stop ends playback, and is a no-op when nothing plays', async () => {
    expect(await stopPlayback()).toEqual({ success: true });
    writePlayableTake();
    await startPlayback();

    expect(await stopPlayback()).toEqual({ success: true });
    expect((spawnMock.mock.results[0].value as ReturnType<typeof fakeProc>).kill).toHaveBeenCalled();
  });

  it('a stopped playback reports no error and no end', async () => {
    writePlayableTake();
    await startPlayback();
    await stopPlayback();

    expect(sender.send).not.toHaveBeenCalled();
  });
});

describe('user facing errors', () => {
  it('every exported error constant is dash free (copy rule)', () => {
    const errors = Object.entries(mod).filter(([k, v]) => k.endsWith('_ERROR') && typeof v === 'string');
    expect(errors.length).toBeGreaterThan(0);
    for (const [, text] of errors) expect(text).not.toMatch(/[-\u2013\u2014]/);
  });
});
