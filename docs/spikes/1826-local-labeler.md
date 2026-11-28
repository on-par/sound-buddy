# Spike #1826 — Mixer AI 5/6: labeled-clip harness + go/no-go on a local labeler

**Outcome: NO-GO.** On held-out takes, the YAMNet head does not beat a linear head on the #1825 DSP features at telling over-compressed from harsh. It is *worse* on over-compressed and not materially better on harsh. Its one clear win (masked) comes from synthetic masker types. It vanishes once the DSP head knows the channel role, which the mixer already knows. Close #1827 and keep the rule-based labels from the #1825 extractor. Details and per-criterion mapping are in the Verdict section below.

This is a spike. Nothing ships in the app. No runtime feature flag, no app code, no installer change. The clip set, model, venv and results live outside the repo.

## Time-box (agreed up front)

Start: Saturday 28 Nov 2026, 9:10 AM America/Chicago.
End: Saturday 28 Nov 2026, 1:10 PM America/Chicago.
Duration: 4 hours.
If you run out of time, stop and write the report with whatever evidence you have. Unfinished work is unproven, not a GO.

Actual: all experiments, the replication and the report finished inside the box (results in hand by about 9:30 AM, report after). Nothing was cut for time.

## Decision 5 — who labels, which source types matter (decided first)

Recorded at 9:10 AM, before any clip was generated or any model was downloaded.

**Who labels**
- Production (if a labeler ever ships): a FOH engineer (the product owner or a trained operator) labels 3–10 s clips from a real listen or take. Labels are the five names in the issue (`over-compressed`, `harsh`, `masked`, `boomy`, `ok`) and are multi-label (over-compressed and harsh can both be true). A model does not label the gold set.
- This spike: the investigator synthesizes clips with a known intended label via documented DSP processing (and on-device `say` for speech-like sources). Synthetic gold is for a separability test only. It is not a substitute for FOH-labeled church audio.

**Source types that matter most (church FOH, in this order)**
1. Pastor lav (speech) — highest; harsh/sibilance vs over-squashed speech.
2. Worship vocal.
3. Drums bus, with kick as a close-mic sibling.
4. Later / lower: acoustic guitar, keys, bass, room/congregation (out of scope for this time-box).

## Verdict criteria (written before results)

- **GO** only if ALL of: licence is Apache/MIT/BSD/CC0; YAMNet latency is comfortable for a ~1 Hz listener on this Mac (clearly under 50 ms mean for embed+head on a 1 s buffer); the embedding head *materially* outperforms the DSP-feature head on held-out takes at the thing the rules already struggle with — especially separating over-compressed from harsh, and/or masked — not just overall accuracy on easy dry-vs-destroyed clips; and the actual test numbers are in this report.
- If the DSP-feature head already separates the axes about as well as YAMNet: **NO-GO**. The model does not earn a runtime; slice 6 (#1827) should not start; keep rule-based labels from the #1825 extractor.
- If the embedding head wins only on obviously synthetic artifacts, or there are no FOH-labeled real clips (this spike has none): no plain GO. Ceiling is **GO-with-named-conditions** (conditions must name a real FOH-labeled set and a re-run gate), and only if the synthetic win is clear and honest.
- If the embedding arm could not be run, latency is too high, licence is wrong, or numbers are missing: **NO-GO**.

Operational definition of "materially outperforms" (fixed at 9:20 AM, before any clip or result existed): on the held-out test takes, the YAMNet head's F1 beats the DSP head's F1 by **≥ 0.10 absolute** on `over-compressed` and `harsh` (or on `masked`), **and** the take-level bootstrap 95% CI of that F1 difference excludes 0. It also has to reduce the over-compressed ↔ harsh cross-confusion (the share of harsh-only clips flagged over-compressed, plus the reverse) on the same test set. Overall accuracy does not count toward this.

## Method

### Labeled clip set (synthetic, out of repo)

- **Where:** `/Volumes/RunnersT7/moltbot-work/sb-1826-probe/clips/set-s1826/` (primary) and `.../set-s1827/` (replication). Each set holds 1152 wavs plus a `manifest.json`, about 330 MB. Nothing is in git, the app, or the installer.
- **Format:** 3.0 s, 48 kHz, mono, 16-bit PCM.
- **Size:** 4 source types × 48 takes × 6 conditions = **1152 clips per set**.
- **Conditions:** `ok`, `over-compressed`, `harsh`, `boomy`, `masked`, `over-compressed+harsh`. Multi-label: the last one carries both labels. `ok` is **derived**: it is true exactly when all four defect heads say no. It is not trained as its own class.
- **Split:** by take, never by processing. Every condition of take K shares K's split. Per source, 32 train and 16 test takes (1/3), so 768 train and 384 test clips. **Voices and texts are also disjoint between train and test**: 19 train vs 9 test `say` voices, 24 train vs 12 test sermon sentences. That is stricter than a take split alone.
- **Seeds:** 1826 (primary) and 1827 (an independent replication set, generated and evaluated the same way).
- **Regenerate with:** `python3 packages/audio-engine/scripts/spike_1826_label_harness.py generate --out DIR --takes 48 --seed 1826`. Needs macOS `say` and `sox`.

**Sources (Decision 5 priorities 1–3)**

| Source | How generated |
|---|---|
| Pastor lav | On-device `say` (no cloud). Random voice from the split's pool, two random sermon sentences, 150–195 wpm. Converted by sox to 48 kHz, leading silence trimmed, random 3 s window. Lav colouring: 80 Hz high-pass, chest bump at 600–900 Hz (+1.5..+4 dB, Q 1.2), treble shelf −2..−6 dB at 8 kHz, pink-noise floor 50–62 dB under the speech. Note: `say` renders at 22.05 kHz, so there is no content above ~11 kHz. |
| Worship vocal | Additive harmonic "sung vowel" synth. Male (110–165 Hz) or female (196–294 Hz) register; 3–6 notes from a major scale; per-note vowel from a 3-formant a/e/i/o/u table; 40 ms portamento; vibrato 0.3–0.6 semitone at 4.8–6.2 Hz; source tilt h^−0.9..−1.4; breath noise (2–12 kHz, −26..−34 dB); sox reverb 10–35%. Crude, and honestly labeled "vocal-like". |
| Kick (close mic) | Pitch-swept sine (120–200 Hz down to 45–65 Hz, τ 15–40 ms) with amplitude decay τ 80–250 ms, plus a 2–5 ms beater click (1.5–10 kHz noise, −10..−22 dB). Quarter notes at 70–130 bpm, with a 25% chance of an extra eighth note. Noise floor −55..−65 dB; 30 Hz high-pass. |
| Drums bus | The same kick on beats 1 and 3. Snare on 2 and 4: 170–230 Hz tone plus 0.8–9 kHz noise, decay 90–180 ms. Hats on eighths: 6.5–16 kHz noise, decay 15–50 ms, −16..−8 dB. Room reverb 15–40%; 30 Hz high-pass. |

**Processing.** Each take is rendered once dry, then once per condition.
- **Every clip, `ok` included,** gets the same kind of mild random "base" chain: a ±2 dB peaking EQ at 200–6000 Hz, plus a 50% chance of gentle 2:1 compression above −20 dB. "Processed vs dry" is therefore not a shortcut.
- **Level:** every clip is RMS-normalised to a random −26..−16 dBFS, with a −0.3 dBFS peak ceiling, so level is not a shortcut either.

| Condition | Processing (sox unless noted) |
|---|---|
| harsh | Peaking EQ 2.5–5 kHz, Q 0.8–1.6, **+4..+10 dB** |
| boomy | Peaking EQ 70–220 Hz, Q 0.7–1.4, **+4..+10 dB**; 50% chance of an added 250–450 Hz mud boost (+4..+8 dB) |
| over-compressed | Peak to −1 dBFS, then `compand`: 1 ms attack, 60 ms decay, 6 dB knee, threshold −36..−22 dB, ratio 6–20:1, 5 ms lookahead. Then make-up drive of **0–8 dB** into a hard clip at 0 dBFS (numpy). |
| masked | A competing source mixed in at **−9..0 dB** relative to the source RMS (before processing). Lav: 50% a second `say` talker, 50% a saw-chord pad (180–2500 Hz). Vocal: 50% a second synth vocal line, 50% a pad. Kick: a sustained bass note (41–82 Hz). Drums bus: a pad (150–3000 Hz). |
| over-compressed+harsh | Harsh EQ, then the over-compression chain |

The severity ranges were widened once (drive 3–12 → 0–8 dB, EQ +6..12 → +4..10 dB, masker −6..0 → −9..0 dB). That followed a 3-take smoke check that showed some trivially destroyed kicks (crest about 1 dB). It happened **before any model or head was run**, and it applies to both arms equally.

### DSP / rules baseline (real #1825 extractor)

- **Extractor:** `packages/audio-engine/scripts/spike_1826_dsp_features.mjs` calls the built `extractPcmListenFeatures` from `packages/audio-engine/dist`. Nothing is reimplemented.
- **Blocks:** each 3 s clip runs as three consecutive 1 s blocks with the `ListenHistory` carried forward, which is what a ~1 Hz listener sees.
- **Feature vector (9-d):** `crestDb`, `presenceToBodyDb`, `lowToBodyDb`, `mudToBodyDb`, `spectralFlatness` and `transientDensityPerSec` are averaged over the blocks; `spectralFlatness` is log10-scaled. `psrDb`, `plrDb` and `lraDb` come from the last block, since they are history features.
- **Nulls:** a null would be encoded as NaN, then imputed to the training mean after z-scoring. **0 nulls occurred** across 2304 clips.
- **`lraDb` is a constant 0 on 3 s clips.** The extractor needs more than 3 short-term blocks for a loudness range, so on these clips it carries no information.
- **Variants:**
  - `dsp_1s`: the middle 1 s block alone, with no history.
  - `dsp_3s_whole`: the whole clip as one block.
- **Hand-rule sanity check (`dsp_stump_rule`):** per label, the single best feature, threshold and direction on the training set.

### Embedding arm (the one allowed model)

- **Model:** Google YAMNet TFLite (`tfhub.dev/google/lite-model/yamnet/tflite/1`). 16,096,668 bytes, sha256 `141fba1c…993c3`, Apache-2.0. Stored at `sb-1826-probe/models/yamnet.tflite`. The licence and size were printed to stdout before the download.
- **Runtime:** `ai-edge-litert` 2.4.1 in a throwaway Python 3.12 venv under the probe dir. 88 MB installed including pip (about 76 MB without), under the ~100 MB cap. No TensorFlow or PyTorch.
- **Input:** each clip is decimated from 48 to 16 kHz with a 97-tap windowed-sinc FIR (numpy), then fed to YAMNet with the official framing (0.96 s windows, 0.48 s hop).
- **Clip embedding:** the 1024-d per-frame embeddings are mean-pooled.
- **Variant:** `yamnet_1s` embeds the middle 1 s only.

### Head (identical for both feature kinds)

- **Model:** one-vs-rest. For each defect label, a binary L2-regularised logistic regression (Newton/IRLS in numpy) on z-scored features, with balanced class weights and a 0.5 threshold.
- **Regularisation:** chosen per label from {0.01, 0.1, 1, 10, 100, 1000} by 4-fold **take-grouped** CV on the training takes only, maximising F1.
- **`ok`:** derived, as above.
- **Dummy baseline:** each of the five columns independently predicts its training-majority value. Every label, `ok` included (prevalence 1/6), is predicted 0, so every F1 is 0. If `ok` were instead derived from the all-negative defects (always `ok`), its F1 would be 0.286 (P 0.167, R 1.0).
- **No scikit-learn or scipy** (scipy alone is about 100 MB).

### Post-hoc sensitivity arm (not pre-registered; context only)

The mixer knows each channel's role (lav, vocal, kick, drums), so a rules-based product can use per-role thresholds for free. `*_per_source` trains the same head separately per source type, for **both** arms. It is reported to put the main result in context, not to decide the verdict.

## Results

All numbers are on held-out test takes (64 takes = 384 clips per seed; support 128 for over-compressed and harsh, 64 for each of the others). P = precision, R = recall.

### Per-label precision / recall / F1 — primary seed 1826 (3 s clips)

| Label | Majority P/R/F1 | Hand rule (stump) P/R/F1 | **DSP head** P/R/F1 | **YAMNet head** P/R/F1 | Support |
|---|---|---|---|---|---|
| over-compressed | 0 / 0 / 0.000 | 0.842 / 0.625 / 0.717 | 0.875 / 0.930 / **0.902** | 0.869 / 0.883 / **0.876** | 128 |
| harsh | 0 / 0 / 0.000 | 0.457 / 0.820 / 0.587 | 0.529 / 0.578 / **0.552** | 0.564 / 0.727 / **0.635** | 128 |
| masked | 0 / 0 / 0.000 | 0.475 / 0.594 / 0.528 | 0.472 / 0.938 / **0.628** | 0.873 / 0.859 / **0.866** | 64 |
| boomy | 0 / 0 / 0.000 | 0.682 / 0.234 / 0.349 | 0.312 / 0.625 / **0.417** | 0.470 / 0.734 / **0.573** | 64 |
| ok (derived) | 0 / 0 / 0.000 | 0.250 / 0.203 / 0.224 | 0.273 / 0.094 / **0.140** | 0.441 / 0.234 / **0.306** | 64 |
| macro F1 (4 defects) | 0.000 | 0.545 | 0.625 | 0.738 | |
| exact label-set match | — | — | 0.344 | 0.560 | |

Hand rules picked on the training set: over-compressed = `plrDb < 8.24`; harsh = `presenceToBodyDb > −10.68`; masked = `presenceToBodyDb < −14.92`; boomy = `mudToBodyDb > 19.37`.

### Replication seed 1827 (independent clips, voices/texts re-split)

| Label | DSP head P/R/F1 | YAMNet head P/R/F1 | Support |
|---|---|---|---|
| over-compressed | 0.893 / 0.977 / **0.933** | 0.772 / 0.820 / **0.795** | 128 |
| harsh | 0.468 / 0.688 / **0.557** | 0.562 / 0.672 / **0.612** | 128 |
| masked | 0.535 / 0.828 / **0.650** | 0.950 / 0.891 / **0.919** | 64 |
| boomy | 0.350 / 0.672 / **0.460** | 0.472 / 0.797 / **0.593** | 64 |
| ok (derived) | 0.368 / 0.109 / **0.169** | 0.463 / 0.297 / **0.362** | 64 |
| macro F1 (4 defects) | 0.650 | 0.730 | |

Majority baseline: 0.000 on every label. Hand rule macro F1: 0.529.

### Take-level bootstrap: F1(YAMNet) − F1(DSP), 1000 resamples of test takes

| Label | Seed 1826, 3 s: Δ [95% CI] | Seed 1827, 3 s: Δ [95% CI] | Seed 1826, 1 s | Seed 1827, 1 s |
|---|---|---|---|---|
| over-compressed | **−0.025** [−0.090, +0.039] | **−0.138** [−0.201, −0.076] | −0.104 [−0.172, −0.039] | −0.176 [−0.241, −0.113] |
| harsh | **+0.082** [+0.010, +0.147] | **+0.056** [−0.008, +0.120] | +0.002 [−0.054, +0.059] | +0.007 [−0.043, +0.060] |
| masked | **+0.234** [+0.140, +0.315] | **+0.271** [+0.192, +0.346] | +0.151 [+0.059, +0.242] | +0.191 [+0.099, +0.290] |
| boomy | +0.157 [+0.077, +0.241] | +0.135 [+0.057, +0.224] | +0.054 [−0.025, +0.135] | +0.037 [−0.039, +0.107] |
| ok | +0.167 [+0.028, +0.303] | +0.196 [+0.038, +0.357] | +0.091 [−0.027, +0.216] | −0.036 [−0.160, +0.088] |

### Confusion view: does the head confuse over-compressed with harsh?

Rows are the true condition (64 clips each). Columns show what the head said on the two axes. Seed 1826, 3 s:

| True condition | DSP: neither / oc only / harsh only / both | YAMNet: neither / oc only / harsh only / both |
|---|---|---|
| ok | 41 / 2 / 16 / 5 | 36 / 0 / 25 / 3 |
| **over-compressed** | 4 / 34 / **0** / **26** | 6 / 28 / **4** / **26** |
| **harsh** | 28 / **1** / 30 / **5** | 16 / **1** / 42 / **5** |
| boomy | 44 / 1 / 19 / 0 | 54 / 0 / 9 / 1 |
| masked | 61 / 3 / 0 / 0 | 55 / 5 / 2 / 2 |
| over-compressed+harsh | 2 / 23 / 3 / 36 | 3 / 15 / 2 / 44 |

**Cross-confusion rate** is (harsh-only clips flagged over-compressed, plus over-compressed-only clips flagged harsh) ÷ 128:

| Arm | Seed 1826 | Seed 1827 |
|---|---|---|
| DSP head, 3 s | **0.250** | **0.352** |
| YAMNet head, 3 s | **0.281** (worse) | **0.320** (better by 4 clips) |
| DSP head, 1 s | 0.367 | 0.375 |
| YAMNet head, 1 s | 0.383 | 0.430 |
| Hand rule | 0.391 | 0.430 |

The failure mode is the same in every arm. Harsh clips are rarely called over-compressed. But **a large share of over-compressed-only clips are also flagged harsh**: DSP 26/64 and 41/64, YAMNet 30/64 and 30/64. Heavy compression plus clipping really does lift 2–5 kHz relative to the body band (clipping harmonics, raised low-level detail), so on audio alone the two labels genuinely overlap. YAMNet does not separate them any better than the 9 DSP numbers do.

### Per source type (seed 1826, F1, 3 s)

| Source | DSP oc | YAM oc | DSP harsh | YAM harsh | DSP masked | YAM masked | DSP boomy | YAM boomy |
|---|---|---|---|---|---|---|---|---|
| pastor lav (priority 1) | **0.88** | 0.70 | 0.33 | **0.52** | 0.42 | **0.74** | 0.36 | 0.41 |
| worship vocal (2) | **0.89** | 0.81 | 0.52 | 0.56 | 0.60 | **0.72** | 0.37 | **0.55** |
| kick (3) | 0.98 | 1.00 | 0.64 | 0.68 | 0.79 | **1.00** | 0.43 | **0.70** |
| drums bus (3) | 0.86 | **0.98** | 0.61 | **0.77** | 0.97 | 1.00 | 0.52 | **0.71** |

Seed 1827, pastor lav: over-compressed DSP **0.91** vs YAMNet 0.56; harsh 0.55 vs 0.53; masked 0.48 vs **0.77**. On the top-priority source, YAMNet is clearly worse at over-compression in both seeds. Harsh is a draw across the two seeds.

### Where the masked win comes from

Most of YAMNet's masked advantage is **precision**: the DSP head over-flags masked on ok, boomy and harsh clips (precision 0.47 and 0.54, vs YAMNet 0.87 and 0.95). Recall is similar. Recall split by masker type, on masked-only test clips:

| Masker | DSP 3 s, s1826 | YAMNet 3 s, s1826 | DSP 3 s, s1827 | YAMNet 3 s, s1827 |
|---|---|---|---|---|
| pad (synth saw chord) | 31/31 | 31/31 | 29/30 | 30/30 |
| bass (under kick) | 15/16 | 16/16 | 13/16 | 16/16 |
| second synth vocal line | 5/8 | 5/8 | 6/10 | 9/10 |
| **second talker over the pastor** | **9/9** | **3/9** | **5/8** | **2/8** |

The one *realistic* church masking case is a competing talker over the pastor's lav. There, YAMNet catches **5 of 17** (both seeds pooled) and the DSP head catches **14 of 17**. YAMNet's masked win comes from recognising an obviously different synthetic instrument (saw pad, sine bass) in the channel. That is exactly the "synthetic artifact" case the criteria exclude from a plain GO.

### Post-hoc: give both heads the channel role (per-source heads)

| Arm | Macro F1, s1826 | Macro F1, s1827 | oc F1 | harsh F1 | masked F1 | boomy F1 | Cross-confusion |
|---|---|---|---|---|---|---|---|
| DSP per-source | **0.783** | **0.779** | 0.973 / 0.955 | 0.716 / 0.684 | 0.755 / 0.818 | 0.688 / 0.659 | 0.219 / 0.312 |
| YAMNet per-source | 0.737 | 0.719 | 0.859 / 0.802 | 0.634 / 0.646 | 0.857 / 0.864 | 0.596 / 0.562 | 0.188 / 0.289 |
| YAMNet global (main arm) | 0.738 | 0.730 | 0.876 / 0.795 | 0.635 / 0.612 | 0.866 / 0.919 | 0.573 / 0.593 | 0.281 / 0.320 |

Bootstrap of YAMNet per-source minus DSP per-source:

| Label | Seed 1826 | Seed 1827 |
|---|---|---|
| over-compressed | −0.114 [−0.181, −0.053] | −0.152 [−0.219, −0.088] |
| harsh | −0.085 [−0.153, −0.017] | −0.037 [−0.099, +0.028] |
| masked | +0.101 [−0.007, +0.197] | +0.046 [−0.028, +0.120] |
| boomy | −0.092 [−0.199, +0.005] | −0.095 [−0.189, +0.001] |

With per-role thresholds, the 9 #1825 numbers beat YAMNet on overall F1 in both seeds. They are significantly better on over-compressed, and better or tied on harsh. YAMNet's masked advantage is no longer significant.

YAMNet per-source does show slightly lower cross-confusion (0.188 and 0.289 vs 0.219 and 0.312). It gets there mostly by flagging fewer over-compressed clips at all: over-compressed recall is 0.836 and 0.789 vs 1.000 and 1.000 for DSP per-source.

### Latency (Apple M4, macOS 27.0.1, Node 24.18.0, Python 3.12.12)

| Stage | 1 s buffer: mean (min–max) ms | 3 s buffer: mean (min–max) ms |
|---|---|---|
| DSP extract: real #1825 TS extractor in Node, min of 3 reps per clip, n=1152 | **2.40** (2.25–7.84), p95 2.45 | 3 chained 1 s blocks: 7.27 (6.91–17.73); one 3 s block: 7.60 (7.18–19.08) |
| Decimate 48→16 kHz (numpy FIR) | 0.535 (0.505–0.650) | 1.65 (1.51–3.73) |
| YAMNet invoke (LiteRT, 1 thread) | 0.684 (0.626–1.011) | 1.74 (1.50–4.85) |
| **YAMNet embed total (decimate + invoke), 1 thread**, n=480 | **1.218** (1.146–1.539), p95 1.297 | **3.39** (3.05–8.58) |
| YAMNet embed total, default threads, n=480 | 1.322 (1.144–2.196) | 3.19 (3.03–4.46) |
| Head (4 logistic units, numpy, one clip) | DSP 0.021–0.036; YAMNet 0.031–0.042 | same |
| **YAMNet embed + head, 1 s** | **≈1.25 ms mean, ≈1.6 ms worst** (budget < 50 ms) | |

- **Cold start:** model load 65.7 ms on the first, cold read; 3.7 ms once warm. First invoke on a 1 s buffer 38.7 ms.
- **Memory:** peak RSS of the Python benchmark process was about 200 MB. That covers Python, numpy and 96 decoded clips, not YAMNet alone.
- **Verdict on latency:** not a blocker for either arm.

### Licence table

| Component | Version | Licence | Apache/MIT/BSD/CC0? | Role |
|---|---|---|---|---|
| YAMNet TFLite model | tfhub lite-model/yamnet/tflite/1 | Apache-2.0 | ✅ | embedding model |
| AudioSet class names | — | CC BY / CC BY-SA | not used (embeddings only, no class-name UI) | — |
| ai-edge-litert (LiteRT) | 2.4.1 | Apache-2.0 | ✅ | TFLite runtime |
| flatbuffers | 25.12.19 | Apache-2.0 | ✅ | litert dependency |
| ml_dtypes | 0.7.0 | Apache-2.0 | ✅ | litert dependency |
| protobuf | 7.36.2 | BSD-3-Clause | ✅ | litert dependency |
| numpy | 2.5.5 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | ✅ | arrays, head, FIR |
| backports.strenum | 1.2.8 | MIT | ✅ | litert dependency |
| **tqdm** | 4.70.1 | **MPL-2.0 AND MIT** | ❌ by the letter (MPL-2.0) | litert dependency; imported only by LiteRT's NPU AOT tool, not the interpreter path |
| **typing_extensions** | 4.16.0 | **PSF-2.0** | ❌ by the letter (permissive, but not on the list) | litert dependency |
| soundfile (bundles libsndfile, LGPL-2.1) | 0.14.0 | BSD-3 wrapper / LGPL lib | ❌ | installed in the probe venv but **never imported**; the harness uses stdlib `wave` |
| cffi / pycparser | 2.1.1 / 3.12 | MIT-0 / BSD-3-Clause | ✅ | soundfile dependency (unused) |
| sox, macOS `say` | system | GPL/LGPL (sox), Apple (say) | n/a | **clip generation only**, not a labeler runtime dependency |
| Harness scripts in this PR | — | MIT (`packages/*`) | ✅ | tooling |

Rejected by rule (not evaluated): MERT (CC-BY-NC), Audio/Music Flamingo (non-commercial), Qwen2.5-Omni (research licence). The model and the core runtime pass. Two transitive Python dependencies (`tqdm`, `typing_extensions`) would need exclusion or an explicit exception before anything shipped. That is moot given the NO-GO.

### No audio left the Mac

- Speech comes from on-device `say`; every other source is synthesized locally with numpy and sox. YAMNet runs locally in LiteRT. No remote inference API is called anywhere in the harness.
- The only network traffic was the pip wheel download (PyPI) and the one model download (tfhub.dev → Google storage). Both happened before any clip existed.
- **Proof run:** the YAMNet embed pass and the Node DSP pass were re-run on all 1152 primary clips under `sandbox-exec` with `(deny network*)`. `curl` was confirmed blocked inside the sandbox. The outputs were **byte-identical** to the normal run: embedding max abs diff 0.0, DSP feature rows identical.

## Verdict

| Criterion | Evidence | Pass? |
|---|---|---|
| Licence Apache/MIT/BSD/CC0 | Model and LiteRT are Apache-2.0. Transitive `tqdm` (MPL-2.0) and `typing_extensions` (PSF-2.0) fail the letter of the rule. | Model and runtime yes; full dependency tree no (fixable) |
| Latency < 50 ms (embed + head, 1 s buffer) | 1.25 ms mean, 1.6 ms max on an M4 | ✅ |
| Over-compressed: YAMNet ≥ +0.10 F1, CI > 0 | −0.025 [−0.090, +0.039] and −0.138 [−0.201, −0.076]. **YAMNet is worse**; at 1 s, worse in both seeds with the CI below 0. | ❌ |
| Harsh: YAMNet ≥ +0.10 F1, CI > 0 | +0.082 [+0.010, +0.147] and +0.056 [−0.008, +0.120]. Below the bar both times; the CI includes 0 on the replication. | ❌ |
| Masked: YAMNet ≥ +0.10 F1, CI > 0 | +0.234 [+0.140, +0.315] and +0.271 [+0.192, +0.346] | ✅ on the number |
| ...and it reduces oc ↔ harsh cross-confusion | 0.281 vs DSP 0.250 (**worse**, primary seed); 0.320 vs 0.352 (better by 4 of 128 clips, replication) | ❌ not on the primary run; not robust |
| The win is not just a synthetic artifact | The masked win is precision on synth pad, sine bass and synth vocal maskers. On the realistic two-talker lav case YAMNet catches 5/17 vs DSP 14/17. With per-role DSP heads the masked gap is not significant (+0.101 [−0.007, +0.197]; +0.046 [−0.028, +0.120]). | ❌ |
| DSP head "about as good" on the axes the rules struggle with | On oc/harsh, DSP ≥ YAMNet. With channel role, DSP beats YAMNet on macro F1 in both seeds (0.783 vs 0.738; 0.779 vs 0.730). | → the NO-GO rule applies |
| FOH-labeled real clips | None. Synthetic gold only, per Decision 5. That alone caps the outcome at GO-with-conditions, and that ceiling only applies to a clear, honest synthetic win, which this is not. | — |

Mapping to the issue's acceptance criteria:
- **Labeled clip set, documented, kept out of the app; Decision 5 first** — done. The set is synthetic, with 1152 clips per seed across pastor lav, vocal, kick and drums bus. The recipe and seeds are above. The audio lives only in the probe dir. Decision 5 was recorded at 9:10 AM, before any clip existed. Limitation: synthetic gold is a separability test only, not FOH-labeled church audio.
- **Rules baseline (#1825) vs one small embedding model + small head** — done. Same one-vs-rest logistic head on the 9 #1825 features vs 1024-d YAMNet embeddings, with a majority baseline and a hand-rule check, on two independent seeds.
- **Accuracy per label, latency on an M-series Mac, licence** — done (tables above).
- **Time-box agreed up front and recorded** — 9:10 AM–1:10 PM CT, 28 Nov 2026, recorded at the top of this report. The operator still needs to paste it into the GitHub issue.
- **No cloud model ever receives audio** — done, with the network-denied re-run proof.
- **Explicit GO / NO-GO with reasoning** — below.

Reasoning: the model is cheap enough and its core licence is fine. But on the question this spike exists to answer, telling over-compressed from harsh, YAMNet does not earn a runtime. It is worse than the 9 #1825 numbers on over-compression, which is the label the top-priority source (pastor lav) most needs. It is not materially better on harsh. And it does not reduce the cross-confusion on the primary run. Its masked win comes from synthetic maskers, fails on the realistic two-talker case, and disappears once the rules use the channel role the app already has.

**Recommended #1827 action: close #1827 (local labeler runtime) unbuilt.** Keep rule-based labels from the #1825 extractor. Two cheap rules follow-ups fell out of this data. Neither needs a model, and either could be its own small issue:
1. **Per-channel-role thresholds** on the #1825 features gave the best numbers in this spike: macro F1 about 0.78 vs 0.62–0.65 for one global rule set.
2. **"Harsh" on a low-crest signal is often a side effect of over-compression.** A rule should check crest/PLR first and phrase harsh as "possibly from over-compression" when both fire.

Re-open condition (not a GO condition): re-run this harness only if a real FOH-labeled set exists (Decision 5 production labelling, at least 30 takes per priority source, take-split). Re-open only if a YAMNet-class head beats a **per-channel-role** DSP head by ≥ 0.10 F1 on over-compressed and harsh, with the take-bootstrap CI above 0.

**NO-GO**
