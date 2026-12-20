// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Pure grading engine for the report card (#130): recording-type classification,
// the letter grade, the ring-arc score kept within that grade's band, and the
// prioritised recommendations. Extracted verbatim from the renderer so the
// product's core loop — the grade — is unit-testable (Vitest) yet shared byte
// for byte with the renderer, which loads it via <script src> and reads it off
// window.grading.
//
// Nothing here touches the DOM or IPC — every function is a pure function of the
// report-card source object built by getReportCardSource(). Behaviour is frozen:
// thresholds, rules, and outputs match the pre-extraction inline code exactly —
// with one deliberate exception owned by #131: the RMS status pill's "good"
// window was widened to the grade's full acceptable band, so a passing grade no
// longer shows a non-"good" RMS pill (see CONFIG.rms and rcRmsStatus).

(function (root) {
  'use strict';

  // #131 — the single source of truth for the grading thresholds shared by the
  // letter grade, the ring score, and the report-card status pills, so each of
  // those numbers lives in exactly one place. Change a value and both the grade
  // and its matching pill move together (proven by grading/*.test.js). Copy-only
  // recommendation cutoffs (e.g. the sub-bass / brilliance advice wording) stay
  // inline in computeRecommendations — they shape phrasing, not the grade or the
  // pills, and reconciling them is out of scope for #131.
  //
  // TD-013 (#407): this module is the single NORMATIVE judgment — the grade the
  // user is scored by. packages/audio-engine/src/report.ts's CLI
  // "[ COMPUTED OBSERVATIONS ]" prose is intentionally non-normative and may use
  // different wording/thresholds; it must never be treated as the grade, and
  // thresholds are never copied between the two. #1246: the audio-engine rules
  // engine now supplies a MEASUREMENT (fired symptoms, via src.symptoms) that
  // this module grades — report.ts's CLI prose remains non-normative and is
  // still never a threshold source.
  const CONFIG = {
    // RMS "average level" in dBFS. [acceptableMin, acceptableMax] is the band
    // the grade treats as passing (no deduction); the pill calls it "good".
    // Outside that band but within [quietEdge, hotEdge] is a single-tier miss
    // (grade drops one letter, pill says "check"); beyond the edges is worse
    // (extra score penalty, pill says "issue"). These tiers are what keep the
    // pill and the grade agreeing in direction.
    rms: { acceptableMin: -20, acceptableMax: -14, quietEdge: -25, hotEdge: -10 },
    // Sample peak in dBFS. Above issueAbove reads as clipping-adjacent ("issue");
    // above checkAbove is hot but usable ("check"); otherwise "good".
    peak: { issueAbove: -1, checkAbove: -3 },
    // Dynamic range in dB. >= good is healthy; >= check is compressed-but-okay;
    // below check is very compressed (grade drops, pill says "issue").
    dynamicRange: { good: 6, check: 3 },
    // Per-band level vs. the mean of the other bands, in dB. hotDiff is the
    // recommendation/score threshold; severeHotDiff drops the letter grade;
    // quietDiff flags a band sitting well below the others in the UI.
    bandBalance: { hotDiff: 12, severeHotDiff: 15, quietDiff: -15, bodyDeficitDb: -4 },
    // Spectral centroid in Hz — the "good" tonal-balance window for the pill.
    centroid: { min: 500, max: 4000 },
    // #135 — EBU R128 level targets, used instead of the rms band whenever the
    // source carries a real loudness measurement (#134). Same tier shape as rms:
    // [acceptableMin, acceptableMax] passes; beyond quietEdge/hotEdge costs extra
    // score. -20..-14 LUFS brackets the common delivery targets a church mix is
    // judged against (-16 LUFS podcast/Apple, -14 LUFS streaming normalization).
    lufs: { acceptableMin: -20, acceptableMax: -14, quietEdge: -25, hotEdge: -10 },
    // True-peak ceiling in dBTP (EBU R128 / streaming-safe maximum). Exceeding it
    // drops a letter even when the sample-peak heuristics look acceptable.
    truePeak: { ceiling: -1 },
    clipping: { briefMaxRunMs: 0.25, briefMaxPer10Min: 5, rateFloorSeconds: 600, sustainedRunMs: 1, sustainedTotalMs: 50, briefTruePeakLetters: 0 },
    raiseLevel: { minSuggestedGainDb: 1 },
  };

  // #266 — Broadcast-ready tightens every grade/score-gating threshold by this
  // many dB in the stricter direction (raise floors, lower ceilings). One named
  // constant applied uniformly, per the issue's "fixed, documented offset" —
  // not a bespoke delta per metric.
  const BROADCAST_STRICTNESS_OFFSET_DB = 2;

  // #1246 — the score cost of a firing tonal symptom, matched to the level /
  // true-peak deductions (both -9) so a symptom is weighted like any other
  // single-letter miss. Named rather than inline because it is a graded
  // threshold, not a formatting number.
  const SYMPTOM_SCORE_PENALTY = 9;

  const REPEATED_CLIP_SCORE_PENALTY = 22;
  const SECONDS_PER_TEN_MINUTES = 600;
  const SECONDS_PER_MINUTE = 60;
  const MAX_RECOMMENDATIONS = 5;
  const MULTICHANNEL_MODE = 'multichannel';
  const LOW_LEVEL_NOTE = 'Recording level is well below the target range.';

  // Immutable snapshot of the casual/default thresholds, captured once at
  // module load before any profile is ever applied. configForProfile always
  // derives from THIS, never from CONFIG's current (possibly already-shifted)
  // values, so switching profiles back and forth never compounds an offset.
  const BASE_CONFIG = JSON.parse(JSON.stringify(CONFIG));

  const GRADING_PROFILES = {
    casual: { id: 'casual', label: 'Casual / volunteer' },
    broadcast: { id: 'broadcast', label: 'Broadcast-ready' },
  };

  let activeGradingProfileId = 'casual';

  // User rubric overrides: a flat map of CONFIG leaf paths ("rms.acceptableMin")
  // to ABSOLUTE values, layered on top of the strictness profile so a user can
  // tune one threshold without forking the whole table. Every leaf of
  // BASE_CONFIG is overridable; the Settings UI exposes the graded subset.
  // Held separately from CONFIG so a profile switch re-derives cleanly
  // (profile shift first, then overrides) and never compounds.
  let rubricOverrides = {};

  // Every "section.key" path of BASE_CONFIG — the set of accepted override
  // paths, derived from the table itself so it can never drift.
  const RUBRIC_PATHS = Object.keys(BASE_CONFIG).reduce((paths, section) => {
    Object.keys(BASE_CONFIG[section]).forEach((key) => { paths.push(section + '.' + key); });
    return paths;
  }, []);

  // Keeps only accepted paths with finite numeric values; everything else is
  // dropped (never thrown — a corrupted setting must not break grading).
  function normalizeRubricOverrides(raw) {
    const clean = {};
    if (!raw || typeof raw !== 'object') return clean;
    RUBRIC_PATHS.forEach((path) => {
      const v = raw[path];
      if (typeof v === 'number' && Number.isFinite(v)) clean[path] = v;
    });
    return clean;
  }

  // Pure: returns a NEW config object, never mutates BASE_CONFIG or CONFIG.
  // Unknown profileId falls back to 'casual' (BASE_CONFIG unshifted).
  // centroid and bandBalance.quietDiff are left unchanged for both profiles —
  // neither ever gates computeGrade/computeScore (centroid only feeds the
  // report card's tonal-balance pill via rcCentroidStatus; quietDiff only
  // feeds report-card.ts's cosmetic "Too Quiet" band verdict) — shifting them
  // would be silent scope creep beyond e2-03's graded rule set.
  // `overrides` (default: the active rubric overrides) are applied last, as
  // absolute values, so an overridden key ignores the profile's shift.
  function configForProfile(profileId, overrides) {
    const cfg = JSON.parse(JSON.stringify(BASE_CONFIG));
    if (profileId === 'broadcast') {
      const d = BROADCAST_STRICTNESS_OFFSET_DB;
      cfg.rms.acceptableMin += d; cfg.rms.acceptableMax -= d;
      cfg.rms.quietEdge += d; cfg.rms.hotEdge -= d;
      cfg.lufs.acceptableMin += d; cfg.lufs.acceptableMax -= d;
      cfg.lufs.quietEdge += d; cfg.lufs.hotEdge -= d;
      cfg.dynamicRange.good += d; cfg.dynamicRange.check += d;
      cfg.bandBalance.hotDiff -= d; cfg.bandBalance.severeHotDiff -= d;
      cfg.truePeak.ceiling -= d;
      cfg.peak.issueAbove -= d; cfg.peak.checkAbove -= d;
    }
    const o = normalizeRubricOverrides(overrides === undefined ? rubricOverrides : overrides);
    Object.keys(o).forEach((path) => {
      const [section, key] = path.split('.');
      cfg[section][key] = o[path];
    });
    return repairConfigOrdering(cfg);
  }

  // Every paired threshold must stay ordered or a rule contradicts itself
  // (rms min above max fails every level; hotDiff above severeHotDiff makes
  // the score row and the letter disagree). A user override is absolute and
  // may cross its partner's profile default, so the pair is repaired here —
  // the one place both values are known — by swapping. Pure: mutates only
  // the fresh copy it is given and returns it.
  function repairConfigOrdering(cfg) {
    // Two overridable values that cross: neither is "right", so swap.
    const order = (obj, lowKey, highKey) => {
      if (obj[lowKey] > obj[highKey]) { const t = obj[lowKey]; obj[lowKey] = obj[highKey]; obj[highKey] = t; }
    };
    // A score-only edge that an override crosses is pushed out to the
    // override (the acceptable band is what the user set; the edge follows).
    const pushEdges = (obj) => {
      obj.quietEdge = Math.min(obj.quietEdge, obj.acceptableMin);
      obj.hotEdge = Math.max(obj.hotEdge, obj.acceptableMax);
    };
    order(cfg.rms, 'acceptableMin', 'acceptableMax');
    pushEdges(cfg.rms);
    order(cfg.lufs, 'acceptableMin', 'acceptableMax');
    pushEdges(cfg.lufs);
    order(cfg.dynamicRange, 'check', 'good');
    order(cfg.bandBalance, 'hotDiff', 'severeHotDiff');
    order(cfg.centroid, 'min', 'max');
    order(cfg.peak, 'checkAbove', 'issueAbove');
    order(cfg.clipping, 'briefMaxRunMs', 'sustainedRunMs');
    return cfg;
  }

  // The profile's thresholds with NO overrides applied, flattened to the same
  // "section.key" paths setRubricOverrides accepts — what the Settings rubric
  // editor shows as each field's default / placeholder.
  function rubricDefaults(profileId) {
    const cfg = configForProfile(profileId, null);
    const flat = {};
    RUBRIC_PATHS.forEach((path) => {
      const [section, key] = path.split('.');
      flat[path] = cfg[section][key];
    });
    return flat;
  }

  // Merges the profile's shifted values into CONFIG's EXISTING nested objects
  // (Object.assign per top-level key) rather than reassigning CONFIG or any of
  // its nested objects — every function in this file, and report-card.ts's
  // direct `grading.CONFIG.bandBalance.*` reads, re-read CONFIG fresh on every
  // call, so this is the one place that needs to change for the whole app to
  // pick up the active profile and rubric.
  function applyActiveConfig() {
    const next = configForProfile(activeGradingProfileId);
    Object.keys(next).forEach((key) => { Object.assign(CONFIG[key], next[key]); });
  }

  function setGradingProfile(profileId) {
    activeGradingProfileId = profileId === 'broadcast' ? 'broadcast' : 'casual';
    applyActiveConfig();
  }

  function getGradingProfile() {
    return GRADING_PROFILES[activeGradingProfileId];
  }

  // Replaces the whole override set (null/undefined/{} clears it) and
  // re-derives CONFIG from the active profile + the new overrides.
  function setRubricOverrides(overrides) {
    rubricOverrides = normalizeRubricOverrides(overrides);
    applyActiveConfig();
  }

  function getRubricOverrides() {
    return Object.assign({}, rubricOverrides);
  }

  // Band label + frequency metadata used to phrase the "too much energy in X"
  // recommendation. Grading-only — the renderer's own band table lives inline.
  // #1625: `plain` is the coach's plain-English band name (lowercase, no
  // hyphenated jargon) used by formatEqMove; `label`/`freq` are unchanged.
  const RC_BAND_INFO = {
    subBass:    { label: 'Sub-bass',   freq: '20-60 Hz',    plain: 'sub-bass' },
    bass:       { label: 'Bass',       freq: '60-250 Hz',   plain: 'bass' },
    lowMid:     { label: 'Low-mid',    freq: '250-500 Hz',  plain: 'low-mids' },
    mid:        { label: 'Mid',        freq: '500Hz-2kHz',  plain: 'mids' },
    highMid:    { label: 'High-mid',   freq: '2-4kHz',      plain: 'upper mids' },
    presence:   { label: 'Presence',   freq: '4-6kHz',      plain: 'presence' },
    brilliance: { label: 'Brilliance', freq: '6-20kHz',     plain: 'highs' },
  };

  // #1625 — the coach must name a control (main EQ or a channel EQ), not just
  // a frequency region, so a church FOH volunteer knows which knob to turn.
  const MAX_SUGGESTED_CUT_DB = 10;
  const MAIN_EQ_CONTROL = 'the main EQ';
  // A single strip (the Analyze room mic) IS the mix, so it is never quoted
  // as the culprit — attribution only fires with a real multi-channel board feed.
  const MIN_CHANNELS_FOR_ATTRIBUTION = 2;

  // Per-band level vs. the mean of the other bands, in dB — measured on the
  // DEVIATION from `targets` when given (the active ideal curve's relative
  // 7-band shape), so a mix whose bands follow the ideal tilt reads as 0 in
  // every band regardless of level. No targets (or a band without one) means
  // a 0 dB target, i.e. the original flat reference.
  function bandDiffFromOthers(bands, key, targets) {
    const target = (k) => {
      const t = targets && typeof targets === 'object' ? targets[k] : undefined;
      return typeof t === 'number' && Number.isFinite(t) ? t : 0;
    };
    const keys = Object.keys(bands);
    const others = keys.filter(k => k !== key).map(k => bands[k] - target(k));
    const avgOthers = others.reduce((a, b) => a + b, 0) / others.length;
    return (bands[key] - target(key)) - avgOthers;
  }

  // The ideal-curve baseline a source was resolved against — `src.baseline`
  // carries { label, bandTargets } (report-card.ts attaches it from the
  // active ideal profile, so every grade consumer sees the same baseline).
  // Null when the source has none: the flat-reference behaviour.
  function baselineTargets(src) {
    const b = src && src.baseline;
    return b && b.bandTargets && typeof b.bandTargets === 'object' ? b.bandTargets : null;
  }
  function baselineLabel(src) {
    const b = src && src.baseline;
    return baselineTargets(src) && typeof b.label === 'string' && b.label ? b.label : null;
  }
  function srcBandDiff(src, key) {
    return bandDiffFromOthers(src.bands, key, baselineTargets(src));
  }
  function maxSrcBandDiff(src) {
    return Object.keys(src.bands).reduce((m, k) => Math.max(m, srcBandDiff(src, k)), 0);
  }

  const DEFICIT_LOW_HZ = 100;
  const DEFICIT_HIGH_HZ = 500;
  const DEFICIT_BASS_LOW_MID_SPLIT_HZ = 250;
  const DEFICIT_SMOOTHING_HALF_WIDTH = 1;
  const DEFICIT_EPSILON_DB = 1e-9;
  const FRIENDLY_DEFICIT_HZ = [100, 120, 150, 200, 250, 300, 400];
  const DEFICIT_BANDS = [
    { key: 'bass', lo: DEFICIT_LOW_HZ, hi: DEFICIT_BASS_LOW_MID_SPLIT_HZ, region: 'body in the bass' },
    { key: 'lowMid', lo: DEFICIT_BASS_LOW_MID_SPLIT_HZ, hi: DEFICIT_HIGH_HZ, region: 'low mids' },
  ];

  function meanOf(xs) {
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  }

  function friendlyDeficitHz(hz) {
    return FRIENDLY_DEFICIT_HZ.reduce((best, f) => (Math.abs(Math.log2(f / hz)) < Math.abs(Math.log2(best / hz)) ? f : best));
  }

  function levelMatchedDeviation(db, offsets) {
    const usable = (i) => Number.isFinite(db[i]) && Number.isFinite(offsets[i]);
    const idx = db.map((_, i) => i).filter(usable);
    if (idx.length === 0) return null;
    const dbMean = meanOf(idx.map((i) => db[i]));
    const offMean = meanOf(idx.map((i) => offsets[i]));
    return db.map((v, i) => (usable(i) ? (v - dbMean) - (offsets[i] - offMean) : null));
  }

  function inDeficitWindow(freqs, dev, i) {
    return i >= 0 && i < dev.length && dev[i] !== null && freqs[i] >= DEFICIT_LOW_HZ && freqs[i] < DEFICIT_HIGH_HZ;
  }

  function deepestSmoothedDeficit(freqs, dev) {
    let best = null;
    for (let i = 0; i < dev.length; i++) {
      if (!inDeficitWindow(freqs, dev, i)) continue;
      const near = [];
      for (let j = i - DEFICIT_SMOOTHING_HALF_WIDTH; j <= i + DEFICIT_SMOOTHING_HALF_WIDTH; j++) {
        if (inDeficitWindow(freqs, dev, j)) near.push(dev[j]);
      }
      const smooth = meanOf(near);
      const tied = best && Math.abs(smooth - best.smooth) <= DEFICIT_EPSILON_DB;
      const deeper = !best || smooth < best.smooth - DEFICIT_EPSILON_DB
        || (tied && near.length > best.count)
        || (tied && near.length === best.count && dev[i] < best.raw - DEFICIT_EPSILON_DB);
      if (deeper) best = { index: i, smooth, raw: dev[i], count: near.length };
    }
    return best;
  }

  function bandDeficit(src) {
    const curve = src && src.curve;
    const b = src && src.baseline;
    if (!curve || !Array.isArray(curve.db) || !Array.isArray(curve.freqs) || !b || !Array.isArray(b.dbOffsets)) return null;
    const n = curve.db.length;
    if (curve.freqs.length !== n || b.dbOffsets.length !== n) {
      console.debug('[#1869] band_deficit skipped: grid length mismatch', 'curve.db=' + n, 'curve.freqs=' + curve.freqs.length, 'baseline.dbOffsets=' + b.dbOffsets.length);
      return null;
    }
    const dev = levelMatchedDeviation(curve.db, b.dbOffsets);
    const deepest = dev && deepestSmoothedDeficit(curve.freqs, dev);
    if (!deepest || deepest.smooth > CONFIG.bandBalance.bodyDeficitDb + DEFICIT_EPSILON_DB) return null;
    const hz = friendlyDeficitHz(curve.freqs[deepest.index]);
    const band = DEFICIT_BANDS.find((d) => hz >= d.lo && hz < d.hi);
    return { band: band.key, region: band.region, hz };
  }

  // Fallback label for a live channel with no saved label and no engine-supplied
  // name — attribution is never blocked on labeling being complete (#262).
  const RC_UNLABELED_CHANNEL_PREFIX = 'Channel ';

  // Picks the channel contributing the most energy to a single band — the
  // loudest bands[bandKey] value wins. Ties resolve to the lowest array index
  // (stable, matches the console's channel order). Returns null when there is
  // no per-channel data or no channel reports that band, so callers fall back
  // to the band-only recommendation text (#262).
  function loudestBandContributor(channels, bandKey) {
    if (!Array.isArray(channels) || channels.length === 0) return null;
    let best = null;
    for (let i = 0; i < channels.length; i++) {
      const ch = channels[i];
      const db = ch && ch.bands ? ch.bands[bandKey] : undefined;
      if (typeof db !== 'number' || !Number.isFinite(db)) continue;
      if (best === null || db > best.db) best = { index: i, db, label: channelLabel(ch, i) };
    }
    return best === null ? null : { index: best.index, label: best.label };
  }

  // Saved label wins, then the engine-supplied channel name, then a generic
  // 1-based fallback (#262 AC: generic "Channel 3" is acceptable).
  function channelLabel(ch, index) {
    const saved = ch && typeof ch.label === 'string' ? ch.label.trim() : '';
    if (saved) return saved;
    const name = ch && typeof ch.name === 'string' ? ch.name.trim() : '';
    if (name) return name;
    return `${RC_UNLABELED_CHANNEL_PREFIX}${index + 1}`;
  }

  // #1625 — the control name an EQ move is phrased against: a named channel's
  // EQ when loudestBandContributor found one, otherwise the main EQ.
  function eqControlFor(contributor) {
    return contributor ? 'the "' + contributor.label + '" channel EQ' : MAIN_EQ_CONTROL;
  }

  // #1625 — one plain-English coach sentence: a direction, the region, an
  // optional amount, and the named control. The single sentence shape every
  // EQ recommendation goes through, so a church FOH volunteer always reads
  // "do this, on this control" rather than just a diagnosis.
  function formatEqMove(verb, region, amountText, control) {
    return verb + ' ' + region + (amountText ? ' about ' + amountText : '') + ' on ' + control + '.';
  }

  // Whether a loudness field (#134) carries a real measurement. -Infinity is a
  // legitimate value (ffmpeg reports "-inf" for silent audio); only NaN, null,
  // or a missing field mean "not measured" — same contract as report-card.ts.
  function measuredLoudness(v) { return typeof v === 'number' && !Number.isNaN(v); }

  // -Infinity is a legitimate LUFS measurement (ffmpeg's "-inf" for a fully
  // silent file), but a raw toFixed(1) renders it as the literal string
  // "-Infinity", breaking the "-∞" convention report-card.ts's fmt() uses for
  // the same value elsewhere on the card. Only the LUFS deduction below can
  // ever receive a non-finite value here — the true-peak deduction's guard
  // (> ceiling) can never be true for -Infinity.
  function fmtLufs(v) { return Number.isFinite(v) ? v.toFixed(1) : (v > 0 ? '∞' : '-∞'); }

  // #1246 — the highest-excess valid symptom on src.symptoms, or null. Shared
  // by symptomDeduction and computeRecommendations so "which symptom names the
  // deduction" is decided in exactly one place.
  function topSymptom(src) {
    const symptoms = Array.isArray(src.symptoms) ? src.symptoms : [];
    let top = null;
    for (const s of symptoms) {
      if (!s || typeof s.symptom !== 'string' || s.symptom === '') continue;
      if (!Number.isFinite(s.excessDb) || !Number.isFinite(s.minExcessDb)) continue;
      if (top === null || s.excessDb > top.excessDb) top = s;
    }
    return top;
  }

  // #1246 — the one seam between the grade and the report card's Troubleshooting
  // section. src.symptoms is the audio-engine rules engine's output
  // (gradeSymptoms(evaluateRules(curve)), attached by
  // reportCardSourceFromAnalysis), so a symptom the card names in prose always
  // costs the grade something — "No deductions" and a named symptom can no
  // longer co-occur. All co-firing symptoms cost exactly ONE letter (the
  // highest-excess one names the deduction): this aligns the two engines
  // without retuning the grading curve, which #1246 puts out of scope.
  //
  // The target string renders the symptom's own minExcessDb. That number is
  // defined once, in packages/audio-engine's RULE_TABLE, and is never declared
  // in CONFIG — grading.js must never grow a band-excess threshold of its own.
  // Note this also means the broadcast profile's strictness offset does not
  // tighten it (see the #1246 ADR).
  function symptomDeduction(src) {
    const top = topSymptom(src);
    if (top === null) return null;
    return {
      rule: 'Tonal symptom: ' + top.symptom,
      measured: '+' + top.excessDb.toFixed(1) + ' dB over reference',
      target: '< +' + top.minExcessDb + ' dB over reference',
      letterImpact: 'Drops one letter',
    };
  }

  function clipSeverity(src) {
    const c = src.clip;
    if (!c || !Number.isFinite(c.events)) return src.clipping ? 'sustained' : 'none';
    if (c.events <= 0) return 'none';
    const k = CONFIG.clipping;
    if (c.longestRunMs >= k.sustainedRunMs || c.totalClippedMs >= k.sustainedTotalMs) return 'sustained';
    const per10Min = c.durationSeconds > 0 ? (c.events * SECONDS_PER_TEN_MINUTES) / Math.max(c.durationSeconds, k.rateFloorSeconds) : Infinity;
    return c.longestRunMs <= k.briefMaxRunMs && per10Min <= k.briefMaxPer10Min ? 'brief' : 'repeated';
  }

  function clipFailsLevel(severity) {
    return severity === 'sustained' || severity === 'repeated';
  }

  function truePeakRuleFires(src) {
    if (!measuredLoudness(src.truePeakDbtp) || src.truePeakDbtp <= CONFIG.truePeak.ceiling) return false;
    return clipSeverity(src) !== 'brief' || CONFIG.clipping.briefTruePeakLetters > 0;
  }

  function clipTimes(src) {
    return src.clip.worst.map((w) => w.t);
  }

  function fmtClipClock(seconds) {
    const m = Math.floor(seconds / SECONDS_PER_MINUTE);
    const sec = Math.floor(seconds % SECONDS_PER_MINUTE);
    return m + ':' + String(sec).padStart(2, '0');
  }

  function clipTimesText(times) {
    const clocks = times.map(fmtClipClock);
    if (clocks.length <= 1) return clocks.join('');
    return clocks.slice(0, -1).join(', ') + ' and ' + clocks[clocks.length - 1];
  }

  function clipEventsText(clip) {
    return clip.events + ' clip events, longest ' + clip.longestRunMs.toFixed(1) + ' ms';
  }

  function levelGraded(src) {
    return src.channelMode !== MULTICHANNEL_MODE;
  }

  function lufsTier(src) {
    if (!levelGraded(src) || !measuredLoudness(src.lufsIntegrated)) return 0;
    const c = CONFIG.lufs;
    const v = src.lufsIntegrated;
    if (v < c.quietEdge || v > c.hotEdge) return 2;
    return v < c.acceptableMin || v > c.acceptableMax ? 1 : 0;
  }

  function lufsBelowBand(src) {
    return levelGraded(src) && measuredLoudness(src.lufsIntegrated) && src.lufsIntegrated < CONFIG.lufs.acceptableMin;
  }

  function rmsRuleFires(src, recType) {
    if (!levelGraded(src) || measuredLoudness(src.lufsIntegrated)) return false;
    if (recType.type === 'low_gain' || recType.type === 'dynamic_service') return false;
    return src.rms < CONFIG.rms.acceptableMin || src.rms > CONFIG.rms.acceptableMax;
  }

  function loudnessGuidance(src) {
    if (!levelGraded(src) || !Number.isFinite(src.lufsIntegrated) || !Number.isFinite(src.truePeakDbtp)) return null;
    const shortfallLu = CONFIG.lufs.acceptableMin - src.lufsIntegrated;
    if (shortfallLu <= 0) return null;
    const headroomDb = CONFIG.truePeak.ceiling - src.truePeakDbtp;
    return {
      shortfallLu,
      headroomDb,
      suggestedGainDb: Math.max(0, Math.min(shortfallLu, headroomDb)),
      needsLimiter: shortfallLu > headroomDb,
    };
  }

  function loudnessAdvice(guidance) {
    if (!guidance) return [];
    const items = [];
    const gain = Math.round(guidance.suggestedGainDb);
    if (gain >= CONFIG.raiseLevel.minSuggestedGainDb) {
      items.push({
        id: 'raise_level',
        text: 'This recording is ' + guidance.shortfallLu.toFixed(1) + ' LU quieter than the target range. Raise the record level by about ' + gain + ' dB.',
        shortfallLu: guidance.shortfallLu,
        suggestedGainDb: guidance.suggestedGainDb,
      });
    }
    if (guidance.needsLimiter) {
      items.push({
        id: 'needs_limiter',
        text: 'Raising the level alone will not reach the target because the peaks are already close to the limit. Add a limiter or compressor on the record feed.',
      });
    }
    return items;
  }

  function analyzeRecordingType(src) {
    const recType = classifyRecording(src);
    return recType.type === 'low_gain' && lufsBelowBand(src) ? Object.assign({}, recType, { note: LOW_LEVEL_NOTE }) : recType;
  }

  function classifyRecording(src) {
    if (clipFailsLevel(clipSeverity(src))) return { type: 'clipping', label: 'Clipping', note: 'Signal is clipping. Reduce input gain immediately.', tone: 'issue' };
    if (src.peak > -3 && src.rms > -12) return { type: 'hot', label: 'Hot', note: 'Recording level is very hot. Consider reducing gain.', tone: 'check' };
    if ((src.contentType === 'mixed' || src.contentType === 'music') && src.peak > -12 && src.dynamicRange != null && src.dynamicRange > 15 && src.rms < -25)
      return { type: 'dynamic_service', label: 'Dynamic Service', note: 'Peaks are healthy; quiet sections are lowering whole-file RMS.', tone: 'info' };
    if (src.peak > -15 && src.rms < -30 && src.dynamicRange != null && src.dynamicRange > 15)
      return { type: 'low_gain', label: 'Low Recording Gain', note: 'Mix is fine but USB record level is low. Raise console USB output toward -18 dBFS RMS.', tone: 'check' };
    if (src.peak < -15 && src.rms < -35)
      return { type: 'low_gain', label: 'Low Recording Gain', note: 'Peak and RMS are very low. Increase the USB recording output level.', tone: 'check' };
    if (src.rms < -25) return { type: 'quiet', label: 'Quiet', note: 'Recording is quieter than typical. Consider more gain.', tone: 'check' };
    if (src.rms >= CONFIG.rms.acceptableMin && src.rms <= CONFIG.rms.hotEdge && src.peak > -6) return { type: 'good', label: 'Good Level', note: 'Recording level is healthy.', tone: 'good' };
    return { type: 'normal', label: 'Normal', note: 'Recording level is within typical range.', tone: 'info' };
  }

  function computeGrade(src) {
    const letters = ['A', 'B', 'C', 'D', 'F'];
    const severity = clipSeverity(src);
    if (severity === 'sustained') return 'F';
    let idx = 0;
    const drop = () => { idx = Math.min(idx + 1, letters.length - 1); };
    const recType = analyzeRecordingType(src);
    if (severity === 'repeated') { drop(); drop(); }
    // #135 — true-peak ceiling rule: applies to all recording types.
    if (truePeakRuleFires(src)) drop();
    if (symptomDeduction(src)) drop();
    for (let i = lufsTier(src); i > 0; i--) drop();
    if (recType.type === 'low_gain') {
      if (src.dynamicRange != null && src.dynamicRange < CONFIG.dynamicRange.check) drop();
      if (maxSrcBandDiff(src) > CONFIG.bandBalance.severeHotDiff) drop();
      return letters[idx];
    }
    if (rmsRuleFires(src, recType)) drop();
    if (src.dynamicRange != null && src.dynamicRange < CONFIG.dynamicRange.good) drop();
    if (maxSrcBandDiff(src) > CONFIG.bandBalance.severeHotDiff) drop();
    return letters[idx];
  }

  // #133 — the per-deduction breakdown behind the letter grade. explainGrade
  // walks the EXACT same rules as computeGrade, in the same order, and records
  // one entry per rule that fired: the rule, the measured value, the config
  // target it missed, and its impact on the letter. This is the data the report
  // card's "Why this grade" section renders, turning an opaque letter into an
  // auditable list. Invariant: the deductions returned here are precisely the
  // rules computeGrade deducted for — same guards, same order — so the breakdown
  // can never claim a deduction the grade didn't take (or omit one it did).
  // Every target string is read from CONFIG (single source, #131), so moving a
  // threshold moves both the grade and the reason shown for it. Returns
  // { grade, clipping, deductions } where deductions is a deterministic list for
  // a fixed input; an empty list is the honest "no deductions" (clean) state.
  // #136 — the honest complement to the deduction list: grading rules that were
  // SKIPPED because the metric could not be measured for this source. Live
  // captures carry dynamicRange == null (real DR needs a finished file for sox to
  // measure crest over time; a live window only has an instantaneous peak/RMS),
  // so computeGrade/computeScore silently omit the DR rule — a live capture is
  // graded on fewer rules than an identical file. That silent divergence is the
  // trust hole this issue closes: explainGrade surfaces the omission here so the
  // card can disclose "DR was not measured; the grade uses fewer metrics" instead
  // of implying every rule ran. Each entry mirrors a deduction's shape (rule /
  // measured / target) so the renderer reuses the same row layout, but note
  // explains why the metric is absent and letterImpact states the rule was not
  // applied (so it reads as disclosure, never as a penalty).
  function skippedRules(src) {
    const skipped = [];
    const ids = [];
    if (src.dynamicRange == null) {
      ids.push('dynamic_range');
      skipped.push({
        rule: 'Dynamic range',
        measured: 'Not measured',
        note: 'Live capture — dynamic range needs a finished file',
        letterImpact: 'Rule skipped — graded on fewer metrics',
      });
    }
    if (!levelGraded(src)) {
      ids.push('loudness');
      skipped.push({
        rule: 'Loudness',
        measured: 'Not graded',
        note: 'This file has more than two channels with audio',
        letterImpact: 'Rule skipped. Graded on fewer metrics.',
      });
    }
    return { notMeasured: skipped, notMeasuredIds: ids };
  }

  function explainGrade(src) {
    // Clipping short-circuits to an automatic F with a single clipping
    // deduction — mirroring computeGrade's src.clipping early return, which
    // never evaluates the other rules. The breakdown reflects that exactly.
    // notMeasured is empty here: clipping alone forces the F (a file clips to F
    // too), so no rule was skipped in a way that changed the outcome — disclosing
    // "graded on fewer metrics" would misattribute a forced F.
    const severity = clipSeverity(src);
    if (severity === 'sustained') {
      return {
        grade: 'F',
        clipping: true,
        deductions: [{
          rule: 'Clipping',
          measured: 'Clipping detected',
          target: 'No clipping',
          letterImpact: 'Automatic F',
        }],
        ruleIds: ['clipping_sustained'],
        notMeasured: [],
        notMeasuredIds: [],
      };
    }

    const deductions = [];
    const ruleIds = [];
    const push = (id, deduction) => { ruleIds.push(id); deductions.push(deduction); };
    const done = () => Object.assign({ grade: computeGrade(src), clipping: false, deductions, ruleIds }, skippedRules(src));
    const recType = analyzeRecordingType(src);
    const maxBandDiff = maxSrcBandDiff(src);
    // Against an ideal curve the deduction's target names the curve, so the
    // reason reads "vs. Worship – Classic" rather than the flat "vs. other bands".
    const bandImbalanceDeduction = () => ({
      rule: 'Band imbalance',
      measured: '+' + maxBandDiff.toFixed(1) + ' dB',
      target: '≤ +' + CONFIG.bandBalance.severeHotDiff + ' dB vs. ' + (baselineLabel(src) || 'other bands'),
      letterImpact: 'Drops one letter',
    });

    if (severity === 'repeated') {
      push('clipping_repeated', {
        rule: 'Clipping',
        measured: clipEventsText(src.clip),
        target: 'No clipping',
        letterImpact: 'Drops two letters',
      });
    }

    if (truePeakRuleFires(src)) {
      push('true_peak', {
        rule: 'True peak over ceiling',
        measured: src.truePeakDbtp.toFixed(1) + ' dBTP',
        target: rcMetricTarget('truePeak'),
        letterImpact: 'Drops one letter',
      });
    }

    const symptom = symptomDeduction(src);
    if (symptom) push('symptom', symptom);

    const tier = lufsTier(src);
    if (tier > 0) {
      push('lufs', {
        rule: 'Integrated loudness out of band',
        measured: fmtLufs(src.lufsIntegrated) + ' LUFS',
        target: rcMetricTarget('lufs'),
        letterImpact: tier > 1 ? 'Drops two letters' : 'Drops one letter',
      });
    }

    if (recType.type === 'low_gain') {
      // Low-gain takes carry their own rule set (RMS ignored, DR floor relaxed
      // to the "check" threshold), matching computeGrade's low_gain branch.
      if (src.dynamicRange != null && src.dynamicRange < CONFIG.dynamicRange.check) {
        push('dynamic_range', {
          rule: 'Dynamic range too low',
          measured: src.dynamicRange.toFixed(1) + ' dB',
          target: '≥ ' + CONFIG.dynamicRange.check + ' dB',
          letterImpact: 'Drops one letter',
        });
      }
      if (maxBandDiff > CONFIG.bandBalance.severeHotDiff) push('band_imbalance', bandImbalanceDeduction());
      return done();
    }

    if (rmsRuleFires(src, recType)) {
      push('rms', {
        rule: 'RMS out of band',
        measured: src.rms.toFixed(1) + ' dBFS',
        target: rcMetricTarget('rms'),
        letterImpact: 'Drops one letter',
      });
    }
    if (src.dynamicRange != null && src.dynamicRange < CONFIG.dynamicRange.good) {
      push('dynamic_range', {
        rule: 'Dynamic range too low',
        measured: src.dynamicRange.toFixed(1) + ' dB',
        // Same config-sourced target the metrics table shows (#132), so the
        // breakdown and the DR metric row can never disagree. (The low_gain
        // branch above can't reuse it — its floor is the relaxed .check value.)
        target: rcMetricTarget('dynamicRange'),
        letterImpact: 'Drops one letter',
      });
    }
    if (maxBandDiff > CONFIG.bandBalance.severeHotDiff) push('band_imbalance', bandImbalanceDeduction());

    return done();
  }

  // Ring arc score, kept within the letter grade's band so the two agree.
  function computeScore(src) {
    const grade = computeGrade(src);
    const bands = { A: [90, 99], B: [80, 89], C: [70, 79], D: [60, 69], F: [38, 55] };
    let score = 100;
    const rt = analyzeRecordingType(src);
    const severity = clipSeverity(src);
    if (severity === 'sustained') score -= 45;
    if (severity === 'repeated') score -= REPEATED_CLIP_SCORE_PENALTY;
    if (truePeakRuleFires(src)) score -= 9;
    if (symptomDeduction(src)) score -= SYMPTOM_SCORE_PENALTY;
    const tier = lufsTier(src);
    if (tier > 0) score -= 9;
    if (tier > 1) score -= 7;
    if (rmsRuleFires(src, rt)) score -= 9;
    if (rmsRuleFires(src, rt) && (src.rms < CONFIG.rms.quietEdge || src.rms > CONFIG.rms.hotEdge)) score -= 7;
    if (src.dynamicRange != null) { if (src.dynamicRange < CONFIG.dynamicRange.check) score -= 15; else if (src.dynamicRange < CONFIG.dynamicRange.good) score -= 8; }
    const maxDiff = maxSrcBandDiff(src);
    if (maxDiff > CONFIG.bandBalance.severeHotDiff) score -= 14; else if (maxDiff > CONFIG.bandBalance.hotDiff) score -= 7;
    const [lo, hi] = bands[grade];
    return Math.round(Math.max(lo, Math.min(hi, score)));
  }

  // #1625 — every EQ recommendation names a control (the main EQ, or a named
  // channel's EQ on a multi-channel feed) so the operator knows what to turn,
  // not just what sounds wrong. A single-strip source (the Analyze room mic)
  // is never attributed to itself.
  function computeRecommendationItems(src) {
    const recs = [];
    const add = (id, text, extra) => { recs.push(Object.assign({ id, text }, extra)); };
    const recType = analyzeRecordingType(src);
    const severity = clipSeverity(src);
    if (clipFailsLevel(severity)) add('clipping', 'CRITICAL: Clipping detected. Reduce input gain immediately.');
    else if (severity === 'brief') {
      const times = clipTimes(src);
      const lead = times.length === 1 ? 'A brief peak hit full scale at ' : 'Brief peaks hit full scale at ';
      add('brief_overs', lead + clipTimesText(times) + '. Check for a bumped mic or leave a little more headroom.', { times });
    }
    const levelAdvice = levelGraded(src);
    const guidance = loudnessGuidance(src);
    const advice = loudnessAdvice(guidance);
    if (recType.type === 'low_gain') {
      if (levelAdvice) add(lufsBelowBand(src) ? 'low_level' : 'low_gain', recType.note);
    } else if (recType.type === 'dynamic_service') {
      if (levelAdvice && lufsTier(src) === 0) add('dynamic_service', recType.note);
    } else if (levelAdvice && src.rms > -10) add('too_hot', 'Your recording is too hot. Reduce gain to avoid clipping.');
    else if (levelAdvice && src.rms < -25 && advice.length === 0) add('too_quiet', 'Your recording is too quiet. Increase input gain or fader levels.');
    advice.forEach((item) => { recs.push(item); });
    if (src.dynamicRange != null && src.dynamicRange < CONFIG.dynamicRange.check) add('compressed', 'Dynamic range is very compressed. Mix may sound lifeless.');
    if (src.bands.subBass > -10) add('sub_bass_hpf', 'Turn on the high-pass filter (low cut) at about 80 Hz on your vocal and instrument channels to clear sub-bass rumble.');
    for (const k of Object.keys(src.bands)) {
      const diff = srcBandDiff(src, k);
      if (diff > CONFIG.bandBalance.hotDiff) {
        const info = RC_BAND_INFO[k];
        const contributor = Array.isArray(src.channels) && src.channels.length >= MIN_CHANNELS_FOR_ATTRIBUTION
          ? loudestBandContributor(src.channels, k) : null;
        const amount = Math.round(Math.min(diff, MAX_SUGGESTED_CUT_DB)) + ' dB';
        add('band_cut', formatEqMove('Cut', 'the ' + info.plain + ' (' + info.freq + ')', amount, eqControlFor(contributor)), { band: k });
      }
    }
    // "Lacks air" is a balance judgment, so it reads the same baseline-relative
    // diff as the band verdicts (the old absolute -40 dBFS cutoff fired on every
    // normally-levelled recording — brilliance density always sits far below
    // -40 dBFS in a real mix).
    if (srcBandDiff(src, 'brilliance') < CONFIG.bandBalance.quietDiff) {
      add('lacks_air', formatEqMove('Boost', 'the highs (above 8 kHz)', '2-3 dB', MAIN_EQ_CONTROL));
    }
    // #1246 — a named symptom must never sit beside "Great job! No major issues
    // detected". The fix text is the rule's own suggestion.instruction, so the
    // advice here and in the Troubleshooting section come from one table row.
    // #1625: the control is appended to the instruction verbatim (ADR-0098
    // keeps RULE_TABLE's instruction text itself untouched).
    const top = topSymptom(src);
    if (top) {
      const fix = typeof top.instruction === 'string' && top.instruction !== '' ? ': ' + top.instruction + ' on ' + MAIN_EQ_CONTROL + '.' : '';
      add('symptom', top.symptom + fix);
    }
    const deficit = bandDeficit(src);
    if (deficit) {
      add('band_deficit', formatEqMove('Add more', deficit.region + ' around ' + deficit.hz + ' Hz', null, MAIN_EQ_CONTROL), { band: deficit.band, hz: deficit.hz });
    }
    if (recs.length === 0) add('all_clear', 'Great job! No major issues detected — levels and balance are solid.');
    return recs.slice(0, MAX_RECOMMENDATIONS);
  }

  function computeRecommendations(src) {
    return computeRecommendationItems(src).map((item) => item.text);
  }

  // Report-card metric status pills. rcRmsStatus shares the RMS band with the
  // grade so the two never contradict: the acceptable band the grade treats as
  // passing reads "good"; any level the grade deducts for (out of band) reads
  // "issue" — mirroring the grade's single in-band / out-of-band RMS test.
  // Before #131 the pill's "good" window (-18..-16) was narrower than the
  // grade's acceptable band, so a passing grade could still show a yellow pill;
  // that is the visible contradiction this issue resolves. We keep the pill a
  // faithful two-way mirror of the grade rather than adding an intermediate
  // "check" tier, so no previously-flagged level is silently downgraded.
  function rcRmsStatus(rms) {
    const c = CONFIG.rms;
    if (rms >= c.acceptableMin && rms <= c.acceptableMax) return 'good';
    return 'issue';
  }

  function rcPeakStatus(peak, clipping) {
    const c = CONFIG.peak;
    if (clipping || peak > c.issueAbove) return 'issue';
    if (peak > c.checkAbove) return 'check';
    return 'good';
  }

  function rcDrStatus(dr) {
    const c = CONFIG.dynamicRange;
    if (dr == null) return 'check';
    if (dr >= c.good) return 'good';
    if (dr >= c.check) return 'check';
    return 'issue';
  }

  function rcCentroidStatus(centroid) {
    const c = CONFIG.centroid;
    if (!centroid) return 'check';
    if (centroid >= c.min && centroid <= c.max) return 'good';
    return 'check';
  }

  // #135 — two-way mirrors of the LUFS / true-peak grade rules, same pattern
  // as rcRmsStatus: the acceptable band reads "good", anything the grade
  // deducts for reads "issue".
  function rcLufsStatus(lufs) {
    const c = CONFIG.lufs;
    return (lufs >= c.acceptableMin && lufs <= c.acceptableMax) ? 'good' : 'issue';
  }

  function rcTruePeakStatus(truePeak) {
    return truePeak > CONFIG.truePeak.ceiling ? 'issue' : 'good';
  }

  // #132 — the config-derived "good" target shown beside each measured metric on
  // the report card, turning an opaque pill into an actionable one. Every string
  // is read from CONFIG (never hardcoded in the renderer): change a threshold and
  // the target text moves with the grade and its pill. The bounds mirror exactly
  // what each pill classifier above treats as "good": the RMS acceptable band,
  // the peak's "check" ceiling, the DR "good" floor, and the centroid window.
  // Metrics with no target in CONFIG (e.g. Clipping) return null, so the card
  // shows an explicit "—" rather than a fabricated range.
  function rcMetricTarget(key) {
    const c = CONFIG;
    switch (key) {
      case 'peak':         return '≤ ' + c.peak.checkAbove + ' dBFS';
      case 'rms':          return c.rms.acceptableMin + ' to ' + c.rms.acceptableMax + ' dBFS';
      case 'dynamicRange': return '≥ ' + c.dynamicRange.good + ' dB';
      case 'centroid':     return c.centroid.min.toLocaleString() + ' to ' + c.centroid.max.toLocaleString() + ' Hz';
      case 'lufs':         return c.lufs.acceptableMin + ' to ' + c.lufs.acceptableMax + ' LUFS';
      case 'truePeak':     return '≤ ' + c.truePeak.ceiling + ' dBTP';
      default:             return null;
    }
  }

  var api = {
    CONFIG: CONFIG,
    RC_BAND_INFO: RC_BAND_INFO,
    BROADCAST_STRICTNESS_OFFSET_DB: BROADCAST_STRICTNESS_OFFSET_DB,
    GRADING_PROFILES: GRADING_PROFILES,
    configForProfile: configForProfile,
    setGradingProfile: setGradingProfile,
    getGradingProfile: getGradingProfile,
    RUBRIC_PATHS: RUBRIC_PATHS,
    rubricDefaults: rubricDefaults,
    setRubricOverrides: setRubricOverrides,
    getRubricOverrides: getRubricOverrides,
    bandDiffFromOthers: bandDiffFromOthers,
    loudestBandContributor: loudestBandContributor,
    eqControlFor: eqControlFor,
    formatEqMove: formatEqMove,
    analyzeRecordingType: analyzeRecordingType,
    levelGraded: levelGraded,
    loudnessGuidance: loudnessGuidance,
    loudnessAdvice: loudnessAdvice,
    computeGrade: computeGrade,
    explainGrade: explainGrade,
    computeScore: computeScore,
    computeRecommendations: computeRecommendations,
    computeRecommendationItems: computeRecommendationItems,
    clipSeverity: clipSeverity,
    clipTimesText: clipTimesText,
    symptomDeduction: symptomDeduction,
    rcRmsStatus: rcRmsStatus,
    rcPeakStatus: rcPeakStatus,
    rcDrStatus: rcDrStatus,
    rcCentroidStatus: rcCentroidStatus,
    rcLufsStatus: rcLufsStatus,
    rcTruePeakStatus: rcTruePeakStatus,
    rcMetricTarget: rcMetricTarget,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.grading = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
