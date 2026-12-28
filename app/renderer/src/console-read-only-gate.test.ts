// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Executable form of the #884 ADR's "no write path exists" acceptance
// criterion, widened by #977's ADR to cover the live channel-state poll: the
// console IPC surface is read-only by construction. #889 adds local scene
// capture: the console walk is still read-only (/node), and the only write is
// a completed `.local.scn` file under app-managed storage. #1942 adds one more
// read, read-console-card-map: a one-shot /node walk resolved to what each
// card channel carries (ADR-0172). A future slice that
// needs a console write path must delete/rewrite this gate in the same PR — a
// visible, reviewable decision instead of a silent one.
//
// #1940 (ADR-0171) is that decision for exactly one write: the vocal EQ
// coach's channel EQ/HPF apply + undo. It lives in its own two files
// (console-eq-write.ts, console-eq-write-ipc.ts), encodes only through the
// package's encodeEqWriteMessage allowlist, and the read-only surface below
// stays exactly as it was. Its own describe block pins that boundary.
//
// ADR-0176 adds the Virtual Soundcheck writer: only
// app/electron/ipc/console-soundcheck-write.ts may reference the soundcheck
// encoder. The last describe block pins that boundary across all of
// app/electron and app/renderer/src.

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const consoleIpcTs = fs.readFileSync(fileURLToPath(new URL('../../electron/ipc/console.ts', import.meta.url)), 'utf8');
const consolePanelTsx = fs.readFileSync(fileURLToPath(new URL('./ConsolePanel.tsx', import.meta.url)), 'utf8');
const consoleStoreTs = fs.readFileSync(fileURLToPath(new URL('./stores/consoleStore.ts', import.meta.url)), 'utf8');
const consoleChannelStateTs = fs.readFileSync(
  fileURLToPath(new URL('../../electron/ipc/console-channel-state.ts', import.meta.url)),
  'utf8'
);
const consoleMetersTs = fs.readFileSync(
  fileURLToPath(new URL('../../electron/ipc/console-meters.ts', import.meta.url)),
  'utf8'
);
const consoleSubscriptionTs = fs.readFileSync(
  fileURLToPath(new URL('../../electron/ipc/console-subscription.ts', import.meta.url)),
  'utf8'
);
const consoleLinkTs = fs.readFileSync(fileURLToPath(new URL('../../electron/ipc/console-link.ts', import.meta.url)), 'utf8');
const consoleCardMapTs = fs.readFileSync(
  fileURLToPath(new URL('../../electron/ipc/console-card-map.ts', import.meta.url)),
  'utf8'
);
const consoleSceneCaptureTs = fs.readFileSync(
  fileURLToPath(new URL('../../electron/ipc/console-scene-capture.ts', import.meta.url)),
  'utf8'
);

// OSC/console write vocabulary that has no legitimate reason to appear in
// any of the three files below. Deliberately excludes bare "set"/"store" —
// those collide with this domain's own legitimate vocabulary (getSettings,
// setManualIp, createConsoleStore/useConsoleStore, the Zustand `set()`
// updater) which is local UI/settings state, not a console write.
const WRITE_VERB_PATTERN =
  /\/set\/|\/recall|\bsaveScene\b|\bstoreScene\b|\bwriteConsole\b|\bsetFader\b|\bmuteChannel\b|\bunmuteChannel\b|\brecallScene\b/i;

describe('Console IPC surface is read-only by construction (#884 ADR, #977 ADR, #889)', () => {
  it('registers only the known read/local-capture ipcMain.handle channels', () => {
    const matches = [...consoleIpcTs.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(matches).toEqual([
      'scan-consoles',
      'fetch-console-identity',
      'read-console-card-map',
      'start-console-live-state',
      'stop-console-live-state',
      'start-console-scene-capture',
      'cancel-console-scene-capture',
    ]);
  });

  it.each([
    ['app/electron/ipc/console.ts', () => consoleIpcTs],
    ['app/electron/ipc/console-channel-state.ts', () => consoleChannelStateTs],
    ['app/electron/ipc/console-meters.ts', () => consoleMetersTs],
    ['app/electron/ipc/console-subscription.ts', () => consoleSubscriptionTs],
    ['app/electron/ipc/console-link.ts', () => consoleLinkTs],
    ['app/electron/ipc/console-scene-capture.ts', () => consoleSceneCaptureTs],
    ['app/electron/ipc/console-card-map.ts', () => consoleCardMapTs],
    ['app/renderer/src/ConsolePanel.tsx', () => consolePanelTsx],
    ['app/renderer/src/stores/consoleStore.ts', () => consoleStoreTs],
  ])('%s contains no console write-verb vocabulary', (_label, getSrc) => {
    expect(getSrc()).not.toMatch(WRITE_VERB_PATTERN);
  });

  it.each([
    ['app/electron/ipc/console.ts', () => consoleIpcTs],
    ['app/electron/ipc/console-channel-state.ts', () => consoleChannelStateTs],
    ['app/electron/ipc/console-card-map.ts', () => consoleCardMapTs],
    ['app/renderer/src/ConsolePanel.tsx', () => consolePanelTsx],
    ['app/renderer/src/stores/consoleStore.ts', () => consoleStoreTs],
  ])('%s never calls encodeOscMessage directly (writes stay inside the read-only delegated modules)', (_label, getSrc) => {
    expect(getSrc()).not.toContain('encodeOscMessage');
  });

  it('console-channel-state.ts sends only /node requests', () => {
    const addresses = [...consoleChannelStateTs.matchAll(/queryConsole\([\s\S]{0,200}?'(\/[^']+)'/g)].map((m) => m[1]);
    expect(addresses).toEqual(['/node']);
  });

  it('console-card-map.ts sends only /node requests and writes nothing', () => {
    const addresses = [...consoleCardMapTs.matchAll(/queryConsole\([\s\S]{0,200}?'(\/[^']+)'/g)].map((m) => m[1]);
    expect(addresses).toEqual(['/node']);
    expect(consoleCardMapTs).not.toMatch(/writeFile|fs\./);
  });

  it('console-scene-capture.ts sends only /node requests and writes only after the complete read succeeds', () => {
    const addresses = [...consoleSceneCaptureTs.matchAll(/queryConsole\([\s\S]{0,200}?'(\/[^']+)'/g)].map((m) => m[1]);
    expect(addresses).toEqual(['/node']);
    expect(consoleSceneCaptureTs.indexOf('captureSceneFromConsole')).toBeLessThan(consoleSceneCaptureTs.indexOf('deps.writeFile'));
  });

  it('the meter path opens no write address — only /renew and /xremote reads, decoding /meters/1', () => {
    const quoted = [...`${consoleMetersTs}\n${consoleSubscriptionTs}`.matchAll(/'(\/[a-z0-9/]+)'/gi)].map((m) => m[1]);
    const uniqueSorted = [...new Set(quoted)].sort();
    expect(uniqueSorted).toEqual(['/renew', '/xremote']);
    expect(consoleMetersTs).toContain('METERS_1_ADDRESS');
  });

  it('ConsolePanel.tsx has no <form action, and every button maps to a known read action', () => {
    expect(consolePanelTsx).not.toMatch(/<form action/);

    const buttonBlocks = consolePanelTsx.split('<button').slice(1);
    expect(buttonBlocks.length).toBeGreaterThan(0);
    for (const block of buttonBlocks) {
      const upToNextTag = block.slice(0, block.indexOf('>') + 200);
      const isKnownReadAction =
        /\.scan\(\)/.test(upToNextTag) ||
        /\.selectConsole\(/.test(upToNextTag) ||
        /\.submitManualIp\(\)/.test(upToNextTag) ||
        /\.startLiveState\(\)/.test(upToNextTag) ||
        /\.stopLiveState\(\)/.test(upToNextTag) ||
        /\.startSceneCapture\(\)/.test(upToNextTag) ||
        /\.cancelSceneCapture\(\)/.test(upToNextTag) ||
        /\.compareLastSceneCaptures\(\)/.test(upToNextTag);
      expect(isKnownReadAction).toBe(true);
    }
  });

  it('the live channel rows are display-only — no interactive element inside them', () => {
    const start = consolePanelTsx.indexOf('id="console-channel-list"');
    expect(start).toBeGreaterThan(-1);
    const block = consolePanelTsx.slice(start, consolePanelTsx.indexOf('</ul>', start));
    expect(block).toContain('console-channel-meter');
    for (const forbidden of ['<button', '<input', 'onClick', 'onChange']) {
      expect(block).not.toContain(forbidden);
    }
  });
});

describe('The one console write path is fenced off (#1940, ADR-0171)', () => {
  const electronIpcDir = fileURLToPath(new URL('../../electron/ipc/', import.meta.url));
  const read = (name: string) => fs.readFileSync(`${electronIpcDir}${name}`, 'utf8');
  const eqWriteTs = read('console-eq-write.ts');
  const eqWriteIpcTs = read('console-eq-write-ipc.ts');

  it('registers only apply and undo, outside console.ts', () => {
    const channels = [...eqWriteIpcTs.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(channels).toEqual(['apply-vocal-eq-to-console', 'undo-vocal-eq-on-console']);
    expect(consoleIpcTs).not.toContain('apply-vocal-eq-to-console');
  });

  it('encodes writes only through encodeEqWriteMessage, never the read-only encoder', () => {
    expect(eqWriteTs).toContain('encodeEqWriteMessage');
    expect(eqWriteTs).not.toContain('encodeOscMessage');
    expect(eqWriteIpcTs).not.toContain('encodeOscMessage');
  });

  it('no other main-process file reaches the write encoder or the channel EQ builder', () => {
    const others = fs
      .readdirSync(electronIpcDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('console-eq-write'));
    for (const file of others) {
      const src = read(file);
      expect(src, file).not.toContain('encodeEqWriteMessage');
      expect(src, file).not.toContain('buildChannelEqWrite');
    }
  });
});

describe('The Virtual Soundcheck writer is the only file that reaches its encoder (ADR-0176 §16)', () => {
  const WRITER = 'electron/ipc/console-soundcheck-write.ts';
  const appDir = fileURLToPath(new URL('../../', import.meta.url));
  const sources = ['electron', 'renderer/src'].flatMap((dir) =>
    fs
      .readdirSync(`${appDir}${dir}`, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f) && !/\.(test|spec)\.\w+$/.test(f))
      .map((f) => `${dir}/${f.replaceAll('\\', '/')}`)
  );
  const read = (file: string) => fs.readFileSync(`${appDir}${file}`, 'utf8');
  // The scan below reads every source file under app/electron and
  // app/renderer/src. On a loaded machine or a slow disk that outruns vitest's
  // 5 s default, so it gets its own budget. It is synchronous, so this cannot
  // hide a hang.
  const TREE_SCAN_TIMEOUT_MS = 60_000;
  // The encoder's functions, its module (but not the writer that shares its
  // name), and the raw byte encoder under every guard.
  const SOUNDCHECK_ENCODER =
    /encodeSoundcheckWriteMessage|buildSoundcheckWrite|assertSoundcheckWriteMessage|assertWithinSoundcheckCeiling|(?<!console-)soundcheck-write\b|encodeOscBytes|osc-encode/;

  it('scans main, preload, the IPC modules and the renderer', () => {
    expect(sources).toEqual(
      expect.arrayContaining([WRITER, 'electron/main.ts', 'electron/preload.ts', 'electron/ipc/console.ts', 'renderer/src/ConsolePanel.tsx', 'renderer/src/stores/virtualSoundcheckStore.ts'])
    );
  });

  it(
    'no other app source names the soundcheck encoder',
    () => {
      expect(sources.filter((file) => SOUNDCHECK_ENCODER.test(read(file)))).toEqual([WRITER]);
    },
    TREE_SCAN_TIMEOUT_MS
  );

  it('the writer names neither the read encoder, the EQ coach encoder nor the EQ builder', () => {
    const writer = read(WRITER);
    expect(writer).toContain('encodeSoundcheckWriteMessage');
    for (const name of ['encodeOscMessage', 'encodeEqWriteMessage', 'buildChannelEqWrite', 'encodeOscBytes']) expect(writer).not.toContain(name);
  });

  it('the writer registers no IPC and opens no socket of its own', () => {
    const writer = read(WRITER);
    expect(writer).not.toMatch(/ipcMain|from 'electron'|dgram|createSharedConsoleSocket/);
  });

  it('pins the soundcheck write channels by name, and keeps them out of console.ts', () => {
    const contract = read('electron/ipc/virtual-soundcheck-contract.ts');
    const WRITE_CHANNELS = {
      armApply: 'arm-soundcheck-apply',
      disarmApply: 'disarm-soundcheck-apply',
      applyStep: 'apply-soundcheck-step',
      runAutoMix: 'run-soundcheck-auto-mix',
      revertChannel: 'revert-soundcheck-channel',
      revertSession: 'revert-soundcheck-session',
    };
    const pinned = [...contract.matchAll(/^ {2}(\w+): '((?:arm|disarm|apply|run|revert)-soundcheck-[\w-]+)',$/gm)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(pinned)).toEqual(WRITE_CHANNELS);
    for (const channel of Object.values(WRITE_CHANNELS)) expect(consoleIpcTs).not.toContain(channel);
  });
});
