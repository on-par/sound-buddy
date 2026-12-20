// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VEQ_VB_H } from './live-capture-panel';
import { CURVE_VB } from './spectrum-display';

const appCss = fs.readFileSync(fileURLToPath(new URL('./styles/app.css', import.meta.url)), 'utf8');
const panelSrc = fs.readFileSync(fileURLToPath(new URL('./AnalyzeLiveEqPanel.tsx', import.meta.url)), 'utf8');
const appSrc = fs.readFileSync(fileURLToPath(new URL('./App.tsx', import.meta.url)), 'utf8');
const modeSwitchSrc = fs.readFileSync(fileURLToPath(new URL('./mode-switch.ts', import.meta.url)), 'utf8');
const analyzeEntryStoreSrc = fs.readFileSync(fileURLToPath(new URL('./stores/analyzeEntryStore.ts', import.meta.url)), 'utf8');
const liveEqPaneSrc = fs.readFileSync(fileURLToPath(new URL('./LiveEqPane.tsx', import.meta.url)), 'utf8');
const recordControlSrc = fs.readFileSync(fileURLToPath(new URL('./AnalyzeRecordControl.tsx', import.meta.url)), 'utf8');
const analyzeRecordSrc = fs.readFileSync(fileURLToPath(new URL('./analyze-record.ts', import.meta.url)), 'utf8');
const analyzeLiveEqSrc = fs.readFileSync(fileURLToPath(new URL('./analyze-live-eq.ts', import.meta.url)), 'utf8');
const analyzeRecordStoreSrc = fs.readFileSync(fileURLToPath(new URL('./stores/analyzeRecordStore.ts', import.meta.url)), 'utf8');
// The Record tab (it replaced #1844's Analyze record inputs): its panel, its
// track model, and the take store it shares with nothing on Analyze.
const recordPanelSrc = fs.readFileSync(fileURLToPath(new URL('./RecordPanel.tsx', import.meta.url)), 'utf8');
const recordTracksSrc = fs.readFileSync(fileURLToPath(new URL('./record-tracks.ts', import.meta.url)), 'utf8');
const recordTakeStoreSrc = fs.readFileSync(fileURLToPath(new URL('./stores/recordTakeStore.ts', import.meta.url)), 'utf8');
const recordTransportSrc = fs.readFileSync(fileURLToPath(new URL('./RecordTransport.tsx', import.meta.url)), 'utf8');
const recordTrackListSrc = fs.readFileSync(fileURLToPath(new URL('./RecordTrackList.tsx', import.meta.url)), 'utf8');
const recordRigBarSrc = fs.readFileSync(fileURLToPath(new URL('./RecordRigBar.tsx', import.meta.url)), 'utf8');
const recordPanelViewSrc = fs.readFileSync(fileURLToPath(new URL('./record-panel-view.ts', import.meta.url)), 'utf8');

// #1640: strips comments before scanning source for forbidden Session
// references, so a file that merely *mentions* LiveEqPane/#live-island in a
// comment (e.g. explaining why it must not reach them) doesn't trip the guard.
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const DOM_MOVING_CALL = /\.(appendChild|insertBefore|replaceChildren|replaceWith|append|prepend)\(/;

// Flat list of app.css rules (comments dropped). Rules nested in an at-rule
// come back with their own selector unless `topLevelOnly` drops them.
interface CssRule { selector: string; body: string }
const AT_RULE_BLOCK = /@[a-z-]+[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g;
function rules(topLevelOnly = false): CssRule[] {
  let css = appCss.replace(/\/\*[\s\S]*?\*\//g, '');
  if (topLevelOnly) css = css.replace(AT_RULE_BLOCK, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2].trim() }));
}
// The body of the one top-level rule whose whole selector list is `selector`.
function ruleBody(selector: string): string {
  const found = rules(true).filter((r) => r.selector === selector);
  expect(found, `expected exactly one "${selector}" rule`).toHaveLength(1);
  return found[0].body;
}
// A custom property's numeric value declared in a rule body.
function cssNumber(body: string, prop: string): number {
  const m = body.match(new RegExp(`${prop}:\\s*([0-9.]+)[a-z]*\\s*;`));
  expect(m, `expected ${prop} in "${body}"`).not.toBeNull();
  return Number(m![1]);
}

describe('#1496 analyze layout: the live EQ owns the primary stage', () => {
  it('folds the source panel and the report-card column away while listening', () => {
    expect(appCss).toContain('body.analyze-listening #source-panel { display:none !important; }');
    expect(appCss).toContain('body.analyze-listening #reportcard-view { display:none !important; }');
  });

  it('force-shows #spectrum-panel so Simple-mode single-column cannot hide the island', () => {
    expect(appCss).toContain('body.analyze-listening #spectrum-panel { display:flex !important; }');
    expect(appCss).toContain('body.single-column #spectrum-panel { display:none; }');
    const analyzeListeningIdx = appCss.indexOf('body.analyze-listening #spectrum-panel { display:flex !important; }');
    const singleColumnIdx = appCss.indexOf('body.single-column #spectrum-panel { display:none; }');
    expect(analyzeListeningIdx).toBeGreaterThan(-1);
    expect(singleColumnIdx).toBeGreaterThan(-1);
    expect(analyzeListeningIdx).toBeLessThan(singleColumnIdx);
  });

  it('gives the EQ card the freed stage (flex:1) with a subordinate actions row', () => {
    expect(ruleBody('.analyze-live-eq .eq-pane-primary')).toMatch(/(^|;)\s*flex:1 0 auto;/);
    expect(appCss).toContain('.analyze-live-eq-actions { display:flex; gap:8px; align-self:flex-start; flex-shrink:0; }');
  });

  it('never forces a height or preserveAspectRatio on the room curve', () => {
    const analyzeRules = rules().filter((r) => r.selector.includes('.analyze-live-eq'));
    expect(analyzeRules.length).toBeGreaterThan(0);
    for (const r of analyzeRules) {
      expect(r.selector).not.toMatch(/svg|\.veq-chart|\.veq(?![-\w])/);
      expect(r.body).not.toContain('preserveAspectRatio');
    }
  });

  it('scopes every new stage rule to body.analyze-listening', () => {
    expect(appCss).not.toContain('\n    #reportcard-view { display:none !important');
    expect(appCss).not.toContain('\n    #source-panel { display:none !important');
  });

  it("leaves Session's docked #live-eq-pane untouched", () => {
    expect(appCss).not.toContain('body.analyze-listening #live-eq-pane');
    expect(panelSrc).not.toContain('live-eq-pane');
  });

  // #1487: the results rail folds onto the #1496 stage as a second column —
  // the room EQ stays flex:1 inside .analyze-stage, the rail is a fixed
  // width so it never competes with the EQ for the dominant column.
  it('lays the results rail out as a fixed-width second column beside the (still flex:1) room EQ', () => {
    expect(appCss).toContain('.analyze-stage { display:flex; flex-direction:row; gap:16px; flex:1; min-height:0; }');
    expect(appCss).toContain('.analyze-results-rail { width:320px; flex-shrink:0;');
    expect(appCss).not.toContain('.analyze-results-rail { flex:1');
  });
});

// The two Analyze text collisions (Room header on the Channel row, band
// labels on the legend). Root cause: the room card shrank below its own
// content and the centered content spilled out of both ends. The card is now
// a size container whose plot (.veq-fit) is sized from the card's height at
// the arc's own aspect ratio, so nothing can spill, and the column scrolls
// once the card reaches its floor. tests/e2e/analyze-layout.spec.ts proves
// the geometry; these pin the rules so a refactor cannot quietly drop them.
describe('Analyze collision fix: the room card never spills its content', () => {
  it('stops the card from shrinking below a floor and centers only when the content fits', () => {
    const card = ruleBody('.analyze-live-eq .eq-pane-primary');
    expect(card).toContain('justify-content:safe center;');
    expect(card).toMatch(/min-height:var\(--analyze-eq-card-min-h\);/);
    expect(card).not.toMatch(/min-height:0[;\s]/);
    expect(cssNumber(ruleBody('.analyze-live-eq'), '--analyze-eq-card-min-h')).toBeGreaterThan(0);
  });

  it('makes the room card (the one holding .veq-fit) a size container', () => {
    expect(ruleBody('.analyze-live-eq .eq-pane-primary:has(> .veq-fit)')).toContain('container-type:size;');
  });

  it('sizes .veq-fit from the card height at the arc viewBox aspect ratio, never wider than the card', () => {
    const fit = ruleBody('.analyze-live-eq .veq-fit');
    expect(fit).toMatch(/width:min\(100%, calc\(\(100cqh - [^;]+\) \* var\(--veq-vb-w\) \/ var\(--veq-vb-h\)\)\);/);
    expect(fit).toContain('margin-inline:auto;');
    const vars = ruleBody('.analyze-live-eq');
    expect(cssNumber(vars, '--veq-vb-w')).toBe(CURVE_VB.w);
    expect(cssNumber(vars, '--veq-vb-h')).toBe(VEQ_VB_H);
  });

  it('keeps the header to one line so the height .veq-fit subtracts for it is exact', () => {
    const head = ruleBody('.analyze-live-eq .eq-pane-primary > .eq-pane-header');
    expect(head).toContain('white-space:nowrap;');
    expect(head).toContain('text-overflow:ellipsis;');
  });

  it('lets the column scroll vertically once the card is at its floor', () => {
    expect(ruleBody('.analyze-live-eq')).toContain('overflow-y:auto;');
  });

  it('pins the legend wrapper (the column flex item) with flex-shrink:0', () => {
    expect(ruleBody('.analyze-live-eq .analyze-live-legend')).toContain('flex-shrink:0;');
    expect(panelSrc).toContain('className="analyze-live-legend"');
  });

  it('renders the Channel picker as the dark .select-wrap control (appearance:none + caret)', () => {
    expect(ruleBody('.select-wrap select')).toContain('appearance:none;');
    expect(panelSrc).toMatch(/<div className="select-wrap">\s*<select\s+id="analyze-listen-channel"/);
    expect(panelSrc).toContain('className="select-caret"');
  });
});

// Multitrack recording moved to its own Record tab: the header Record button
// and Analyze's record inputs are gone, and the Record tab owns the stage.
describe('Record tab shell rules', () => {
  it('Analyze no longer mounts any record inputs', () => {
    expect(panelSrc).not.toMatch(/AnalyzeRecordInputs|RecordPanel/);
  });

  it('drops every rule for the removed header Record button and Analyze record inputs', () => {
    for (const gone of ['#record-button-island', '#header-center', '.analyze-record-inputs', '.analyze-armed-', '.record-btn']) {
      expect(appCss, gone).not.toContain(gone);
    }
  });

  it('lays the header out as two columns now that the center slot is gone', () => {
    expect(ruleBody('#header')).toContain('grid-template-columns:minmax(0,1fr) auto;');
  });

  it('scrolls a crowded tab bar instead of pushing Settings and the license badge off the window', () => {
    expect(ruleBody('#header-left')).toContain('min-width:0;');
    const tabs = ruleBody('#mode-tabs');
    expect(tabs).toContain('min-width:0;');
    expect(tabs).toContain('overflow-x:auto;');
  });

  it('gives the Record tab the whole stage, like the Mixer tab', () => {
    expect(ruleBody('body.record-active #workspace')).toContain('display:none');
    expect(ruleBody('#tab-record.active')).toBe(ruleBody('#tab-mixer.active'));
  });

  it('hides the Record tab, its stage and its island for the free tier', () => {
    expect(ruleBody('body.not-pro .mode-tab[data-mode="record"], body.not-pro #tab-record, body.not-pro #record-island'))
      .toBe('display:none !important;');
  });

  it('shows a pulsing red dot only inside a recording Record tab, still under reduced motion', () => {
    expect(ruleBody('.tab-rec-dot')).toContain('display:none;');
    expect(ruleBody('.mode-tab[data-recording="true"] .tab-rec-dot')).toMatch(/display:inline-block;[\s\S]*animation:sbrecdot /);
    const reduced = appCss.match(/@media \(prefers-reduced-motion: reduce\) \{ \.mode-tab\[data-recording="true"\] \.tab-rec-dot \{ animation:none; \} \}/);
    expect(reduced).not.toBeNull();
  });

  it('portals the Record panel onto #record-island exactly once and drops the header RecordButton portal', () => {
    expect(appSrc).toContain("createPortal(<RecordPanel />, document.getElementById('record-island')!)");
    expect((appSrc.match(/<RecordPanel \/>/g) ?? []).length).toBe(1);
    expect(appSrc).not.toContain('<RecordButton');
    expect(appSrc).not.toContain('record-button-island');
  });
});

// #1606: static source guards pinning ADR-0141 — Session's docked LiveEqPane
// (#live-eq-pane, shown only while appMode === 'live') and Analyze's live-EQ
// island (#analyze-live-island, shown only when analyzeLiveEqView(...) is not
// hidden) must never share or move a DOM node. A future change that portals
// one surface into the other's node, moves a node between them, or has one
// surface reach into the other's markup would break the mutual-exclusion
// invariant these guards protect without any of the other tests in this file
// noticing.
describe('#1606 ADR-0141: Session pane and Analyze island never share or move a node', () => {
  it('App.tsx portals each surface into its own node only, exactly once', () => {
    expect(appSrc).toContain("createPortal(<LiveEqPane />, document.getElementById('live-eq-pane-body')!)");
    expect(appSrc).toContain("createPortal(<AnalyzeLiveEqPanel />, document.getElementById('analyze-live-island')!)");
    expect((appSrc.match(/<LiveEqPane \/>/g) ?? []).length).toBe(1);
    expect((appSrc.match(/<AnalyzeLiveEqPanel \/>/g) ?? []).length).toBe(1);
  });

  it.each([
    ['mode-switch.ts', modeSwitchSrc],
    ['stores/analyzeEntryStore.ts', analyzeEntryStoreSrc],
    ['LiveEqPane.tsx', liveEqPaneSrc],
    ['AnalyzeLiveEqPanel.tsx', panelSrc],
  ])('%s never moves a DOM node', (_name, src) => {
    expect(src).not.toMatch(DOM_MOVING_CALL);
  });

  it('mode-switch.ts never looks up either surface node directly', () => {
    expect(modeSwitchSrc).not.toContain("getElementById('live-eq-pane");
    expect(modeSwitchSrc).not.toContain("getElementById('analyze-live-island')");
  });

  it('analyzeEntryStore.ts never looks up either surface node directly', () => {
    expect(analyzeEntryStoreSrc).not.toContain("getElementById('live-eq-pane");
    expect(analyzeEntryStoreSrc).not.toContain("getElementById('analyze-live-island')");
  });

  it('LiveEqPane.tsx never references the Analyze island', () => {
    expect(liveEqPaneSrc).not.toContain('analyze-live-island');
    expect(liveEqPaneSrc).not.toContain('AnalyzeLiveEqPanel');
  });

  it('AnalyzeLiveEqPanel.tsx does not import LiveEqPane', () => {
    expect(panelSrc).not.toMatch(/from '\.\/LiveEqPane'/);
  });
});

// #1640: extends the ADR-0141 guards above to the Analyze Live routing added
// by #1637 (AnalyzeLiveEqPanel auto-listen)/#1641 (AnalyzeRecordControl.tsx,
// analyze-record.ts, stores/analyzeRecordStore.ts)/#1644 (pending-intent
// clearing in analyzeEntryStore), and adds a guard over Session's DAW chrome
// (.daw-shell, #daw-session-record, #daw-session-bpm, .daw-transport-time) —
// none of which the #1606 guards above scan.
describe('#1640 Analyze Live routing never reaches Session DAW chrome or LiveEqPane', () => {
  const ANALYZE_LIVE_MODULES: [string, string][] = [
    ['AnalyzeLiveEqPanel.tsx', panelSrc],
    ['AnalyzeRecordControl.tsx', recordControlSrc],
    ['analyze-record.ts', analyzeRecordSrc],
    ['analyze-live-eq.ts', analyzeLiveEqSrc],
    ['stores/analyzeRecordStore.ts', analyzeRecordStoreSrc],
    ['stores/analyzeEntryStore.ts', analyzeEntryStoreSrc],
    ['RecordPanel.tsx', recordPanelSrc],
    ['record-tracks.ts', recordTracksSrc],
    ['stores/recordTakeStore.ts', recordTakeStoreSrc],
    ['RecordTransport.tsx', recordTransportSrc],
    ['RecordTrackList.tsx', recordTrackListSrc],
    ['RecordRigBar.tsx', recordRigBarSrc],
    ['record-panel-view.ts', recordPanelViewSrc],
  ];

  it.each(ANALYZE_LIVE_MODULES)('%s never names a Session DAW chrome selector', (_n, src) => {
    expect(stripComments(src)).not.toMatch(/['"`.#]daw-/);
  });

  it.each(ANALYZE_LIVE_MODULES)("%s never references Session's #live-island or #live-eq-pane", (_n, src) => {
    const code = stripComments(src);
    expect(code).not.toMatch(/(?<!analyze-)live-island/);
    expect(code).not.toContain('live-eq-pane');
  });

  // ADR-0168: with Measurement Input "None (use board channel)", Analyze Live
  // grades the Board measurement channel on the Session board capture. Only
  // analyzeEntryStore may import that, and only these named capture
  // functions, never a Session component.
  const BOARD_CAPTURE_IMPORT = "import { runtime, startLiveCapture, stopCaptureIfRunning } from '../LiveControls';";
  it.each(ANALYZE_LIVE_MODULES)('%s never imports a Session surface component', (n, src) => {
    const checked = n === 'stores/analyzeEntryStore.ts' ? src.replace(BOARD_CAPTURE_IMPORT, '') : src;
    expect(checked).not.toMatch(/from '\.\.?\/(LiveEqPane|LiveWorkspace|LiveCapturePanel|LiveControls)'/);
  });

  it.each(ANALYZE_LIVE_MODULES)('%s never moves a DOM node', (_n, src) => {
    expect(src).not.toMatch(DOM_MOVING_CALL);
  });

  it.each(ANALYZE_LIVE_MODULES)("%s never drives Session's capture path (ADR-0159)", (_n, src) => {
    expect(stripComments(src)).not.toMatch(/\b(startCapture|recordCapture)\(/);
  });

  it('no body.analyze-listening rule in app.css targets Session DAW chrome, #live-island or #live-eq-pane', () => {
    const cssNoComments = appCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...cssNoComments.matchAll(/([^{}]+)\{/g)]
      .map((m) => m[1])
      .filter((s) => s.includes('analyze-listening'));
    expect(selectors.length).toBeGreaterThan(0);
    for (const sel of selectors) {
      expect(sel).not.toMatch(/\.daw-|#live-island|#live-eq-pane|#tab-live|\.mode-tab/);
    }
  });

  it('stripComments keeps code and drops comments', () => {
    const stripped = stripComments("// LiveEqPane\nconst a = 'x';\n/* #live-island */\nconst b = 1;");
    expect(stripped).not.toContain('LiveEqPane');
    expect(stripped).not.toContain('live-island');
    expect(stripped).toContain("const a = 'x';");
    expect(stripped).toContain('const b = 1;');
  });
});
