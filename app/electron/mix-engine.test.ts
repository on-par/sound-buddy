// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  MIX_ENGINE_BINARY,
  MIX_ENGINE_CANCEL_SIGNAL,
  buildRenderArgs,
  createLineSplitter,
  createMixEngineRunner,
  mixEngineDevCandidates,
  parseMixEngineLine,
  resolveMixEngineBin,
  type MixEngineChild,
  type MixEngineEvent,
} from './mix-engine';

describe('parseMixEngineLine', () => {
  it('parses every event the helper emits', () => {
    expect(parseMixEngineLine('{"type":"plugins","plugins":[{"componentId":"aufx:dcmp:appl","name":"AUDynamicsProcessor","manufacturer":"Apple","hasCustomView":true}]}'))
      .toEqual({ type: 'plugins', plugins: [{ componentId: 'aufx:dcmp:appl', name: 'AUDynamicsProcessor', manufacturer: 'Apple', hasCustomView: true }] });
    expect(parseMixEngineLine('{"type":"start","durationSeconds":2,"sampleRate":48000,"outputs":["main","drums"]}'))
      .toEqual({ type: 'start', durationSeconds: 2, sampleRate: 48000, outputs: ['main', 'drums'] });
    expect(parseMixEngineLine('{"type":"progress","fraction":0.5,"renderedSeconds":1}'))
      .toEqual({ type: 'progress', fraction: 0.5, renderedSeconds: 1 });
    expect(parseMixEngineLine('{"type":"warning","message":"w"}')).toEqual({ type: 'warning', message: 'w' });
    expect(parseMixEngineLine('{"type":"done","outputs":[{"id":"main","path":"/o/main.wav"}],"seconds":1.5}'))
      .toEqual({ type: 'done', outputs: [{ id: 'main', path: '/o/main.wav' }], seconds: 1.5 });
    expect(parseMixEngineLine('{"type":"cancelled"}')).toEqual({ type: 'cancelled' });
    expect(parseMixEngineLine('{"type":"error","code":"plugin-missing","message":"Install it."}'))
      .toEqual({ type: 'error', code: 'plugin-missing', message: 'Install it.' });
  });

  it('drops malformed lines and malformed entries instead of trusting them', () => {
    expect(parseMixEngineLine('')).toBeNull();
    expect(parseMixEngineLine('not json')).toBeNull();
    expect(parseMixEngineLine('[]')).toBeNull();
    expect(parseMixEngineLine('null')).toBeNull();
    expect(parseMixEngineLine('{"type":"mystery"}')).toBeNull();
    expect(parseMixEngineLine('{"type":"progress","fraction":"half"}')).toBeNull();
    expect(parseMixEngineLine('{"type":"start","durationSeconds":1,"sampleRate":48000,"outputs":"main"}')).toBeNull();
    expect(parseMixEngineLine('{"type":"warning"}')).toBeNull();
    expect(parseMixEngineLine('{"type":"error","message":"m"}')).toBeNull();
    expect(parseMixEngineLine('{"type":"done","outputs":[{"id":1}],"seconds":1}')).toEqual({ type: 'done', outputs: [], seconds: 1 });
    expect(parseMixEngineLine('{"type":"done","outputs":null,"seconds":"x"}')).toBeNull();
    expect(parseMixEngineLine('{"type":"plugins","plugins":[{"componentId":"x"},{"componentId":"aufx:a:b","name":"n","manufacturer":"m","hasCustomView":false}]}'))
      .toEqual({ type: 'plugins', plugins: [{ componentId: 'aufx:a:b', name: 'n', manufacturer: 'm', hasCustomView: false }] });
    expect(parseMixEngineLine('{"type":"plugins"}')).toBeNull();
  });
});

describe('createLineSplitter', () => {
  it('reassembles lines split across chunks and flushes a trailing partial line', () => {
    const lines: string[] = [];
    const s = createLineSplitter((l) => lines.push(l));
    s.push('{"a":1}\n{"b"');
    s.push(':2}\r\n\n{"c":3}');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    s.flush();
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    s.flush();
    expect(lines).toHaveLength(3);
  });
});

describe('resolveMixEngineBin', () => {
  it('uses the bundled helper in a packaged app', () => {
    expect(resolveMixEngineBin({ isPackaged: true, resourcesPath: '/App/Contents/Resources', repoRoot: '/r', env: {}, exists: () => true }))
      .toBe('/App/Contents/Resources/bin/sb-mix-engine');
    expect(resolveMixEngineBin({ isPackaged: true, resourcesPath: '/App/Contents/Resources', repoRoot: '/r', env: {}, exists: () => false }))
      .toBeNull();
  });

  it('honours an explicit override, then the first dev build that exists', () => {
    expect(resolveMixEngineBin({ isPackaged: false, resourcesPath: '', repoRoot: '/r', env: { SOUND_BUDDY_MIX_ENGINE: '/x/sb' }, exists: () => true }))
      .toBe('/x/sb');
    const debug = '/r/native/mix-engine/.build/debug/sb-mix-engine';
    expect(resolveMixEngineBin({ isPackaged: false, resourcesPath: '', repoRoot: '/r', env: {}, exists: (p) => p === debug })).toBe(debug);
    expect(resolveMixEngineBin({ isPackaged: false, resourcesPath: '', repoRoot: '/r', env: {}, exists: () => false })).toBeNull();
  });

  it('prefers release builds over debug ones in dev', () => {
    const c = mixEngineDevCandidates('/r');
    expect(c[0]).toBe('/r/native/mix-engine/.build/out/Products/Release/sb-mix-engine');
    expect(c.indexOf('/r/native/mix-engine/.build/release/sb-mix-engine')).toBeLessThan(c.indexOf('/r/native/mix-engine/.build/debug/sb-mix-engine'));
    expect(c.every((p) => p.endsWith(`/${MIX_ENGINE_BINARY}`))).toBe(true);
  });
});

describe('buildRenderArgs', () => {
  it('defaults mix.json and the output folder inside the session', () => {
    expect(buildRenderArgs({ sessionDir: '/s' })).toEqual(['render', '--session', '/s', '--mix', '/s/mix.json', '--out', '/s/mixdown']);
  });

  it('passes an explicit mix, output and tail', () => {
    expect(buildRenderArgs({ sessionDir: '/s', mixPath: '/m.json', outDir: '/o', tailSeconds: 2 }))
      .toEqual(['render', '--session', '/s', '--mix', '/m.json', '--out', '/o', '--tail', '2']);
  });
});

// A fake child: tests push stdout and end it with a code.
class FakeChild extends EventEmitter implements MixEngineChild {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed: NodeJS.Signals[] = [];
  kill(signal: NodeJS.Signals) {
    this.killed.push(signal);
    return true;
  }
  out(...events: object[]) {
    this.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit('close', code, signal);
  }
}

function runner(bin: string | null = '/bin/sb-mix-engine') {
  const children: FakeChild[] = [];
  const spawn = vi.fn((_cmd: string, _args: string[]) => {
    const c = new FakeChild();
    children.push(c);
    return c;
  });
  const log = vi.fn();
  const r = createMixEngineRunner({ spawn, resolveBin: () => bin, log });
  return { r, spawn, children, log };
}

describe('createMixEngineRunner.listPlugins', () => {
  it('returns the plugin list from the helper', async () => {
    const { r, spawn, children } = runner();
    const p = r.listPlugins();
    expect(spawn).toHaveBeenCalledWith('/bin/sb-mix-engine', ['list-plugins']);
    children[0].out({ type: 'plugins', plugins: [{ componentId: 'aufx:nbeq:appl', name: 'AUNBandEQ', manufacturer: 'Apple', hasCustomView: true }] });
    children[0].exit(0);
    await expect(p).resolves.toEqual({
      success: true,
      plugins: [{ componentId: 'aufx:nbeq:appl', name: 'AUNBandEQ', manufacturer: 'Apple', hasCustomView: true }],
    });
  });

  it('reports the helper error, an exit without output, a spawn failure, or a missing helper', async () => {
    const a = runner();
    const pa = a.r.listPlugins();
    a.children[0].out({ type: 'error', code: 'engine', message: 'Core Audio is down — restart the Mac.' });
    a.children[0].exit(1);
    await expect(pa).resolves.toEqual({ success: false, error: 'Core Audio is down — restart the Mac.' });

    const b = runner();
    const pb = b.r.listPlugins();
    b.children[0].stderr.emit('data', Buffer.from('dyld: missing symbol'));
    b.children[0].exit(null, 'SIGSEGV');
    await expect(pb).resolves.toEqual({ success: false, error: expect.stringContaining('SIGSEGV') });
    expect(b.log).toHaveBeenCalledWith(expect.stringContaining('dyld: missing symbol'));

    const c = runner();
    const pc = c.r.listPlugins();
    c.children[0].emit('error', new Error('EACCES'));
    await expect(pc).resolves.toEqual({ success: false, error: expect.stringContaining('EACCES') });

    const d = runner(null);
    await expect(d.r.listPlugins()).resolves.toEqual({ success: false, error: expect.stringContaining('reinstall') });
    expect(d.spawn).not.toHaveBeenCalled();
  });
});

describe('createMixEngineRunner.render', () => {
  it('streams events and resolves with the written files', async () => {
    const { r, spawn, children } = runner();
    const events: MixEngineEvent[] = [];
    const p = r.render({ sessionDir: '/s' }, (e) => events.push(e));
    expect(spawn).toHaveBeenCalledWith('/bin/sb-mix-engine', buildRenderArgs({ sessionDir: '/s' }));
    expect(r.isRendering()).toBe(true);
    children[0].out(
      { type: 'start', durationSeconds: 1, sampleRate: 48000, outputs: ['main'] },
      { type: 'progress', fraction: 1, renderedSeconds: 1 },
      { type: 'done', outputs: [{ id: 'main', path: '/s/mixdown/main.wav' }], seconds: 0.2 },
    );
    children[0].exit(0);
    await expect(p).resolves.toEqual({ success: true, outputs: [{ id: 'main', path: '/s/mixdown/main.wav' }], seconds: 0.2 });
    expect(events.map((e) => e.type)).toEqual(['start', 'progress', 'done']);
    expect(r.isRendering()).toBe(false);
  });

  it('refuses a second render while one runs', async () => {
    const { r, children } = runner();
    const first = r.render({ sessionDir: '/s' }, () => undefined);
    await expect(r.render({ sessionDir: '/t' }, () => undefined))
      .resolves.toEqual({ success: false, error: expect.stringContaining('already running') });
    children[0].exit(0);
    await expect(first).resolves.toEqual({ success: false, error: expect.stringContaining('exit 0') });
  });

  it('reports a helper error with its code', async () => {
    const { r, children } = runner();
    const p = r.render({ sessionDir: '/s' }, () => undefined);
    children[0].out({ type: 'error', code: 'plugin-missing', message: 'Install the plugin.' });
    children[0].exit(1);
    await expect(p).resolves.toEqual({ success: false, code: 'plugin-missing', error: 'Install the plugin.' });
  });

  it('cancels with SIGTERM and reports cancelled', async () => {
    const { r, children } = runner();
    const p = r.render({ sessionDir: '/s' }, () => undefined);
    const c = r.cancel();
    expect(children[0].killed).toEqual([MIX_ENGINE_CANCEL_SIGNAL]);
    children[0].out({ type: 'cancelled' });
    children[0].exit(130);
    await expect(c).resolves.toEqual({ success: true });
    await expect(p).resolves.toEqual({ success: false, cancelled: true, error: 'Render cancelled.' });
  });

  it('treats a cancel that kills the helper before it reports as cancelled', async () => {
    const { r, children } = runner();
    const p = r.render({ sessionDir: '/s' }, () => undefined);
    void r.cancel();
    children[0].exit(null, 'SIGTERM');
    await expect(p).resolves.toEqual({ success: false, cancelled: true, error: 'Render cancelled.' });
  });

  it('settles once when the child reports both close and error, and logs lines it ignores', async () => {
    const { r, children, log } = runner();
    const p = r.render({ sessionDir: '/s' }, () => undefined);
    children[0].stdout.emit('data', Buffer.from('garbage\n'));
    children[0].out({ type: 'done', outputs: [], seconds: 0 });
    children[0].exit(0);
    children[0].emit('error', new Error('late'));
    await expect(p).resolves.toEqual({ success: true, outputs: [], seconds: 0 });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ignored output line: garbage'));
  });

  it('cancel with nothing running is a no-op', async () => {
    const { r } = runner();
    await expect(r.cancel()).resolves.toEqual({ success: false, error: 'No render is running.' });
  });

  it('reports a missing helper and a spawn failure', async () => {
    await expect(runner(null).r.render({ sessionDir: '/s' }, () => undefined))
      .resolves.toEqual({ success: false, error: expect.stringContaining('reinstall') });
    const { r, children } = runner();
    const p = r.render({ sessionDir: '/s' }, () => undefined);
    children[0].emit('error', new Error('ENOENT'));
    await expect(p).resolves.toEqual({ success: false, error: expect.stringContaining('ENOENT') });
    expect(r.isRendering()).toBe(false);
  });
});
