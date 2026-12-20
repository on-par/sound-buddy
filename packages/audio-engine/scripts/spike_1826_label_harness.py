#!/usr/bin/env python3
"""
Spike (#1826): labeled-clip harness + go/no-go on a local labeler.

Builds a synthetic, take-split labeled clip set (over-compressed, harsh,
masked, boomy, ok) for the church-FOH source types decided in Decision 5
(pastor lav, worship vocal, kick, drums bus), then compares a small linear
head trained on the #1825 listen-extractor features (computed by the real
TypeScript extractor via spike_1826_dsp_features.mjs) against the same head
trained on mean-pooled YAMNet embeddings. This is a decision spike, not
product code: see docs/spikes/1826-local-labeler.md for the findings.

Nothing here ships in the app. Clips, models and results live OUTSIDE the
repo (pass a probe directory). No audio is sent anywhere: speech comes from
on-device `say`, everything else is synthesized locally, and YAMNet runs
locally through LiteRT.

Usage:
  python3 spike_1826_label_harness.py generate --out DIR [--takes N] [--seed S]
  node    spike_1826_dsp_features.mjs DIR/manifest.json DIR/dsp.ndjson
  python3 spike_1826_label_harness.py embed --manifest DIR/manifest.json \
            --model PATH/yamnet.tflite --out DIR/yamnet.npz [--threads N]
  python3 spike_1826_label_harness.py evaluate --manifest DIR/manifest.json \
            --dsp DIR/dsp.ndjson --emb DIR/yamnet.npz --out DIR/results.json

Dependencies: numpy (all commands); sox and macOS `say` (generate);
ai-edge-litert (embed only, imported lazily). The pure helpers below need only
numpy, so test_spike_1826_label_harness.py runs without LiteRT, sox or `say`.
"""

import argparse
import json
import math
import os
import random
import subprocess
import sys
import time
import warnings
import wave

import numpy as np

SR = 48000
YAMNET_SR = 16000
DECIMATE_FACTOR = SR // YAMNET_SR
CLIP_SECONDS = 3.0
BLOCK_SECONDS = 1.0
DEFAULT_TAKES_PER_SOURCE = 48
DEFAULT_TEST_FRACTION = 1.0 / 3.0
DEFAULT_SEED = 1826

DEFECT_LABELS = ("over-compressed", "harsh", "masked", "boomy")
ALL_LABELS = DEFECT_LABELS + ("ok",)
CONDITIONS = {
    "ok": (),
    "over-compressed": ("over-compressed",),
    "harsh": ("harsh",),
    "boomy": ("boomy",),
    "masked": ("masked",),
    "over-compressed+harsh": ("over-compressed", "harsh"),
}
SOURCES = ("pastor-lav", "vocal", "kick", "drums-bus")

DSP_FEATURES = (
    "crestDb", "psrDb", "plrDb", "lraDb", "spectralFlatness",
    "presenceToBodyDb", "lowToBodyDb", "mudToBodyDb", "transientDensityPerSec",
)
DSP_HISTORY_FEATURES = ("psrDb", "plrDb", "lraDb")
FLATNESS_FLOOR = 1e-12

L2_GRID = (0.01, 0.1, 1.0, 10.0, 100.0, 1000.0)
INNER_FOLDS = 4
DECISION_THRESHOLD = 0.5
NEWTON_MAX_ITERS = 100
NEWTON_TOL = 1e-7
BOOTSTRAP_RESAMPLES = 1000
DECIMATE_TAPS = 97

TARGET_RMS_DBFS = (-26.0, -16.0)
PEAK_CEILING_DBFS = -0.3

VOICES = (
    "Aman", "Daniel (English (UK))", "Eddy (English (UK))", "Eddy (English (US))",
    "Evan (Enhanced)", "Flo (English (UK))", "Flo (English (US))", "Fred",
    "Grandma (English (UK))", "Grandma (English (US))", "Grandpa (English (UK))",
    "Grandpa (English (US))", "Karen", "Kathy", "Moira (English (Ireland))",
    "Ralph", "Reed (English (UK))", "Reed (English (US))", "Rishi",
    "Rocko (English (UK))", "Rocko (English (US))", "Samantha (English (US))",
    "Sandy (English (UK))", "Sandy (English (US))", "Shelley (English (UK))",
    "Shelley (English (US))", "Tara", "Tessa",
)

TEXTS = (
    "Good morning church, please open your bibles to the book of Romans, chapter eight.",
    "This week we are continuing our series on the parables that Jesus told by the sea.",
    "If you are visiting with us for the first time, we are so glad that you are here.",
    "Let us bow our heads together and ask the Lord to speak to us this morning.",
    "The kids ministry will meet in the fellowship hall right after the second song.",
    "Grace is not something we earn, it is a gift that we receive with open hands.",
    "I want you to picture a farmer walking along a dusty road scattering his seed.",
    "Some of that seed fell on rocky ground, and it sprang up quickly but withered away.",
    "Our youth group is collecting canned food for the shelter downtown this month.",
    "Turn to the person next to you and tell them that God is not finished with them.",
    "When Peter stepped out of the boat, he kept his eyes on Jesus and walked on water.",
    "The offering baskets will come around now, and you can also give online anytime.",
    "Next Sunday we will celebrate communion together during the eleven o'clock service.",
    "Hope is an anchor for the soul, firm and secure, even when the storm is raging.",
    "Please stand with me as we read the passage aloud together from the screen.",
    "The men's breakfast starts at seven on Saturday, and there will be plenty of coffee.",
    "Love is patient, love is kind, it does not envy and it does not boast.",
    "We had over forty volunteers serve at the community dinner on Thursday night.",
    "Write down one name this week of someone you can pray for every single morning.",
    "The prodigal son came to his senses and started the long walk back to his father.",
    "Small groups are a great way to get connected, and sign up sheets are in the lobby.",
    "Faith comes by hearing, and hearing by the word, so let us listen closely today.",
    "Our missions team just returned from Guatemala with incredible stories to share.",
    "Do not worry about tomorrow, for tomorrow will worry about itself, Jesus said.",
    "The choir will be singing a special arrangement after the sermon this morning.",
    "Remember that the parking lot on the east side is closed for repaving this week.",
    "He leads me beside still waters, he restores my soul, he guides me in his path.",
    "Baptism class meets in room two oh four after the service, everyone is welcome.",
    "There is no condemnation for those who are in Christ, and that is good news today.",
    "Our building fund update is printed in the bulletin you received at the door.",
    "Jesus took the five loaves and two fish, looked up to heaven, and gave thanks.",
    "Let me tell you about a conversation I had with my neighbor over the fence.",
    "As we close, the prayer team will be at the front if you need someone to pray with.",
    "Children are a blessing, and our nursery volunteers do amazing work every week.",
    "Come to me, all you who are weary and burdened, and I will give you rest.",
    "We are going to sing one more song, and then the band will play us out.",
)

VOWEL_FORMANTS = {
    "a": ((800, 80, 1.0), (1150, 90, 0.5), (2900, 120, 0.25)),
    "e": ((400, 60, 1.0), (1600, 80, 0.35), (2700, 120, 0.25)),
    "i": ((270, 60, 1.0), (2300, 100, 0.3), (3000, 120, 0.3)),
    "o": ((450, 70, 1.0), (800, 80, 0.45), (2830, 100, 0.12)),
    "u": ((325, 50, 1.0), (700, 60, 0.25), (2530, 170, 0.08)),
}
MAJOR_SCALE = (0, 2, 4, 5, 7, 9, 11, 12)


# ─── Pure helpers (numpy only — exercised by the colocated test) ────────────

def split_takes(take_ids, test_fraction, seed):
    """Assign each take id to "train" or "test" deterministically. All clips of
    a take share its split, so processing variants never leak across splits."""
    ids = sorted(set(take_ids))
    if not 0.0 < test_fraction < 1.0:
        raise ValueError("test_fraction must be between 0 and 1 (exclusive) — pass e.g. 0.33")
    if len(ids) < 2:
        raise ValueError("need at least 2 takes to split — generate more takes with --takes")
    rng = random.Random(seed)
    shuffled = ids[:]
    rng.shuffle(shuffled)
    n_test = min(len(ids) - 1, max(1, round(len(ids) * test_fraction)))
    test = set(shuffled[:n_test])
    return {t: ("test" if t in test else "train") for t in ids}


def split_pool(pool, test_fraction, seed):
    """Split a pool (voices, texts) into disjoint train/test sub-pools."""
    items = list(pool)
    rng = random.Random(seed)
    rng.shuffle(items)
    n_test = max(1, round(len(items) * test_fraction))
    return {"train": items[n_test:], "test": items[:n_test]}


def encode_labels(condition):
    """Multi-hot vector over ALL_LABELS. "ok" is derived: it is 1 exactly when
    no defect label is present (it is not an independently trained class)."""
    if condition not in CONDITIONS:
        raise ValueError(f"unknown condition {condition!r} — expected one of {sorted(CONDITIONS)}")
    defects = CONDITIONS[condition]
    vec = [1 if label in defects else 0 for label in DEFECT_LABELS]
    vec.append(ok_from_defects(vec))
    return vec


def ok_from_defects(defect_vec):
    return 0 if any(defect_vec) else 1


def dsp_vector(blocks):
    """Encode one clip's per-block #1825 ListenFeatures (a list of dicts from
    consecutive 1 s blocks with carried history) into a fixed vector ordered as
    DSP_FEATURES. Block-local features are averaged over non-null blocks;
    history features (psr/plr/lra) take the last block's value, i.e. what the
    live listener emits after the whole clip. spectralFlatness is log10-scaled.
    A feature that is null in every block encodes as NaN (imputed later)."""
    if not blocks:
        raise ValueError("no feature blocks for clip — re-run spike_1826_dsp_features.mjs")
    out = []
    for name in DSP_FEATURES:
        if name in DSP_HISTORY_FEATURES:
            values = [blocks[-1][name]] if blocks[-1][name] is not None else []
        else:
            values = [b[name] for b in blocks if b[name] is not None]
        if not values:
            out.append(float("nan"))
            continue
        value = sum(values) / len(values)
        if name == "spectralFlatness":
            value = math.log10(max(value, FLATNESS_FLOOR))
        out.append(float(value))
    return out


def fit_standardizer(X):
    """Column means/stds ignoring NaN; zero-variance columns get std 1."""
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        mean = np.nanmean(X, axis=0)
        std = np.nanstd(X, axis=0)
    mean = np.where(np.isnan(mean), 0.0, mean)
    std = np.where((np.isnan(std)) | (std < 1e-12), 1.0, std)
    return mean, std


def apply_standardizer(X, mean, std):
    """Standardize; NaN (null feature) becomes 0, i.e. train-mean imputation."""
    Z = (X - mean) / std
    return np.where(np.isnan(Z), 0.0, Z)


def sigmoid(z):
    return 0.5 * (1.0 + np.tanh(0.5 * z))


def balanced_weights(y):
    y = np.asarray(y, dtype=float)
    n = len(y)
    n_pos = y.sum()
    n_neg = n - n_pos
    if n_pos == 0 or n_neg == 0:
        return np.ones(n)
    return np.where(y > 0.5, n / (2.0 * n_pos), n / (2.0 * n_neg))


def fit_logistic(X, y, l2, sample_weight=None):
    """L2-regularized binary logistic regression by Newton/IRLS. The bias is
    not penalized. Returns a weight vector whose last entry is the bias."""
    X = np.asarray(X, dtype=float)
    y = np.asarray(y, dtype=float)
    n, d = X.shape
    Xb = np.hstack([X, np.ones((n, 1))])
    sw = np.ones(n) if sample_weight is None else np.asarray(sample_weight, dtype=float)
    reg = np.full(d + 1, float(l2))
    reg[-1] = 0.0
    w = np.zeros(d + 1)
    for _ in range(NEWTON_MAX_ITERS):
        p = sigmoid(Xb @ w)
        grad = Xb.T @ (sw * (p - y)) + reg * w
        hess = (Xb.T * (sw * p * (1.0 - p))) @ Xb
        hess[np.diag_indices_from(hess)] += reg + 1e-9
        step = np.linalg.solve(hess, grad)
        w -= step
        if np.max(np.abs(step)) < NEWTON_TOL:
            break
    return w


def predict_logistic(w, X):
    X = np.asarray(X, dtype=float)
    return sigmoid(X @ w[:-1] + w[-1])


def prf(y_true, y_pred):
    """Precision, recall, F1 and support (positives in y_true) for one label.
    Undefined precision/recall (no predicted / no true positives) report 0."""
    tp = sum(1 for t, p in zip(y_true, y_pred) if t and p)
    fp = sum(1 for t, p in zip(y_true, y_pred) if not t and p)
    fn = sum(1 for t, p in zip(y_true, y_pred) if t and not p)
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return {"precision": precision, "recall": recall, "f1": f1, "support": tp + fn}


def oc_harsh_confusion(conditions, pred_oc, pred_harsh):
    """Rows: true condition. Columns: what the head said about the two axes the
    issue cares about — neither, over-compressed only, harsh only, both."""
    table = {}
    for cond, oc, harsh in zip(conditions, pred_oc, pred_harsh):
        row = table.setdefault(cond, {"neither": 0, "oc-only": 0, "harsh-only": 0, "both": 0})
        key = "both" if oc and harsh else "oc-only" if oc else "harsh-only" if harsh else "neither"
        row[key] += 1
    return table


def cross_confusion_rate(table):
    """Share of single-defect oc/harsh clips that the head also flags with the
    *other* axis: harsh-only clips flagged over-compressed, plus the reverse."""
    harsh = table.get("harsh", {})
    oc = table.get("over-compressed", {})
    n = sum(harsh.values()) + sum(oc.values())
    if n == 0:
        return 0.0
    wrong = harsh.get("oc-only", 0) + harsh.get("both", 0) + oc.get("harsh-only", 0) + oc.get("both", 0)
    return wrong / n


def best_stump(X, y, names):
    """Hand-rule sanity check: the single feature + threshold + direction with
    the best F1 on the given (training) data."""
    best = {"f1": -1.0}
    for j, name in enumerate(names):
        col = X[:, j]
        finite = col[~np.isnan(col)]
        for thr in np.unique(np.percentile(finite, np.linspace(2, 98, 49))):
            for direction in (">", "<"):
                pred = (col > thr) if direction == ">" else (col < thr)
                f1 = prf(list(y), list(pred))["f1"]
                if f1 > best["f1"]:
                    best = {"feature": name, "index": j, "threshold": float(thr), "direction": direction, "f1": f1}
    return best


def apply_stump(stump, X):
    col = X[:, stump["index"]]
    return (col > stump["threshold"]) if stump["direction"] == ">" else (col < stump["threshold"])


def decimate_taps(factor=DECIMATE_FACTOR, taps=DECIMATE_TAPS):
    """Windowed-sinc (Blackman) low-pass at 0.9 x the post-decimation Nyquist."""
    cutoff = 0.9 / factor
    n = np.arange(taps) - (taps - 1) / 2.0
    h = cutoff * np.sinc(cutoff * n) * np.blackman(taps)
    return h / h.sum()


def decimate(x, factor=DECIMATE_FACTOR, taps=None):
    """Anti-aliased integer decimation (48 kHz -> 16 kHz for YAMNet)."""
    h = decimate_taps(factor) if taps is None else taps
    return np.convolve(np.asarray(x, dtype=np.float64), h, mode="same")[::factor]


def read_wav_mono(path):
    """Read a 16-bit PCM wav to float64 mono in [-1, 1) and its sample rate."""
    with wave.open(path, "rb") as w:
        if w.getsampwidth() != 2:
            raise ValueError(f"{path}: only 16-bit PCM wav is supported — convert with sox -b 16")
        frames = w.readframes(w.getnframes())
        channels = w.getnchannels()
        rate = w.getframerate()
    data = np.frombuffer(frames, dtype="<i2").astype(np.float64) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    return data, rate


def write_wav_mono(path, samples, rate=SR):
    pcm = np.clip(np.round(np.asarray(samples) * 32767.0), -32768, 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())


def db_to_amp(db):
    return 10.0 ** (db / 20.0)


def rms_dbfs(x):
    ms = float(np.mean(np.square(x)))
    return 10.0 * math.log10(ms) if ms > 0 else -math.inf


def normalize_level(x, target_rms_dbfs, peak_ceiling_dbfs=PEAK_CEILING_DBFS):
    """Scale to a target RMS, then pull down if the peak would pass the ceiling."""
    current = rms_dbfs(x)
    if not math.isfinite(current):
        return x
    y = x * db_to_amp(target_rms_dbfs - current)
    peak = float(np.max(np.abs(y)))
    ceiling = db_to_amp(peak_ceiling_dbfs)
    return y * (ceiling / peak) if peak > ceiling else y


# ─── Synthesis (numpy + local sox / say) ────────────────────────────────────

def _sox_f32(args, stdin_bytes=None):
    proc = subprocess.run(args, input=stdin_bytes, capture_output=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"sox failed ({' '.join(args)}): {proc.stderr.decode(errors='replace')[:300]} — check that sox is on PATH")
    return np.frombuffer(proc.stdout, dtype="<f4").astype(np.float64)


def sox_effects(x, effects):
    if not effects:
        return x
    raw = ["-t", "f32", "-r", str(SR), "-c", "1"]
    data = np.asarray(x, dtype="<f4").tobytes()
    y = _sox_f32(["sox", "-V1", *raw, "-", *raw, "-", *effects], data)
    if len(y) >= len(x):
        return y[: len(x)]
    return np.pad(y, (0, len(x) - len(y)))


def say_to_array(voice, text, rate_wpm, tmpdir, tag):
    aiff = os.path.join(tmpdir, f"{tag}.aiff")
    proc = subprocess.run(["say", "-v", voice, "-r", str(rate_wpm), "-o", aiff, text], capture_output=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"say failed for voice {voice!r}: {proc.stderr.decode(errors='replace')[:200]} — check the voice is installed (say -v '?')")
    y = _sox_f32(["sox", "-V1", aiff, "-t", "f32", "-r", str(SR), "-c", "1", "-", "silence", "1", "0.02", "-50d"])
    os.remove(aiff)
    return y


def fit_length(x, n, rng):
    if len(x) >= n:
        start = rng.randint(0, len(x) - n) if len(x) > n else 0
        return x[start:start + n].copy()
    reps = int(math.ceil(n / max(1, len(x))))
    return np.tile(x, reps)[:n].copy()


def noise_band(rng_np, n, low, high):
    spec = np.fft.rfft(rng_np.standard_normal(n))
    freqs = np.fft.rfftfreq(n, 1.0 / SR)
    spec[(freqs < low) | (freqs > high)] = 0
    y = np.fft.irfft(spec, n)
    return y / (np.max(np.abs(y)) + 1e-12)


def pink_noise(rng_np, n):
    spec = np.fft.rfft(rng_np.standard_normal(n))
    freqs = np.fft.rfftfreq(n, 1.0 / SR)
    spec[1:] /= np.sqrt(freqs[1:])
    spec[0] = 0
    y = np.fft.irfft(spec, n)
    return y / (np.sqrt(np.mean(y * y)) + 1e-12)


def gen_speech(rng, rng_np, n, voice, texts, tmpdir, tag):
    text = " ".join(rng.sample(texts, 2))
    y = say_to_array(voice, text, rng.randint(150, 195), tmpdir, tag)
    y = fit_length(y, n, rng)
    lav = ["highpass", "80", "equalizer", str(rng.randint(600, 900)), "1.2q", f"{rng.uniform(1.5, 4.0):.2f}",
           "treble", f"{rng.uniform(-6.0, -2.0):.2f}", "8000"]
    y = sox_effects(y, lav)
    floor = pink_noise(rng_np, n) * np.sqrt(np.mean(y * y)) * db_to_amp(-rng.uniform(50.0, 62.0))
    return y + floor


def _smooth(x, seconds):
    k = max(1, int(SR * seconds))
    return np.convolve(x, np.ones(k) / k, mode="same")


def gen_vocal(rng, rng_np, n):
    t = np.arange(n) / SR
    base = rng.uniform(110.0, 165.0) if rng.random() < 0.5 else rng.uniform(196.0, 294.0)
    n_notes = rng.randint(3, 6)
    cuts = sorted(rng.sample(range(int(0.3 * SR), n - int(0.3 * SR)), n_notes - 1))
    bounds = [0, *cuts, n]
    semis = np.zeros(n)
    formants = np.zeros((n, 3, 3))
    env = np.zeros(n)
    for i in range(n_notes):
        a, b = bounds[i], bounds[i + 1]
        semis[a:b] = rng.choice(MAJOR_SCALE)
        formants[a:b] = VOWEL_FORMANTS[rng.choice(sorted(VOWEL_FORMANTS))]
        seg = np.ones(b - a)
        att, rel = min(len(seg), int(0.06 * SR)), min(len(seg), int(0.08 * SR))
        seg[:att] = np.linspace(0, 1, att)
        seg[len(seg) - rel:] *= np.linspace(1, 0.2, rel)
        env[a:b] = seg * db_to_amp(rng.uniform(-3.0, 0.0))
    semis = _smooth(semis, 0.04)
    for k in range(3):
        for m in range(3):
            formants[:, k, m] = _smooth(formants[:, k, m], 0.05)
    vib = rng.uniform(0.3, 0.6) * np.sin(2 * np.pi * rng.uniform(4.8, 6.2) * t) * np.clip(t / 0.4, 0, 1)
    f0 = base * 2.0 ** ((semis + vib) / 12.0)
    phase = 2 * np.pi * np.cumsum(f0) / SR
    tilt = rng.uniform(0.9, 1.4)
    y = np.zeros(n)
    for h in range(1, int(9000 / base) + 1):
        fh = h * f0
        gain = np.zeros(n)
        for k in range(3):
            fc, bw, amp = formants[:, k, 0], formants[:, k, 1], formants[:, k, 2]
            gain += amp / (1.0 + ((fh - fc) / (bw / 2.0)) ** 2)
        gain = (gain + 0.02) * h ** (-tilt) * (fh < 0.45 * SR)
        y += gain * np.sin(h * phase)
    y *= env
    y /= np.max(np.abs(y)) + 1e-12
    breath = noise_band(rng_np, n, 2000, 12000) * env * db_to_amp(-rng.uniform(26.0, 34.0))
    y = y + breath
    return sox_effects(y, ["reverb", str(rng.randint(10, 35)), "50", "60"])


def _kick_hit(rng, rng_np, length):
    t = np.arange(length) / SR
    f_start, f_end = rng.uniform(120.0, 200.0), rng.uniform(45.0, 65.0)
    f = f_end + (f_start - f_end) * np.exp(-t / rng.uniform(0.015, 0.04))
    body = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / rng.uniform(0.08, 0.25))
    click_len = int(rng.uniform(0.002, 0.005) * SR)
    click = np.zeros(length)
    click[:click_len] = noise_band(rng_np, click_len, 1500, 10000) * np.hanning(click_len) * db_to_amp(-rng.uniform(10.0, 22.0))
    return body + click


def _place(track, hit, at, gain):
    if at >= len(track):
        return
    end = min(len(track), at + len(hit))
    track[at:end] += gain * hit[: end - at]


def _beat_grid(rng, n):
    bpm = rng.uniform(70.0, 130.0)
    beat = int(SR * 60.0 / bpm)
    offset = rng.randint(0, beat // 2)
    return beat, offset


def gen_kick(rng, rng_np, n):
    beat, offset = _beat_grid(rng, n)
    hit = _kick_hit(rng, rng_np, int(0.6 * SR))
    y = np.zeros(n)
    pos = offset
    while pos < n:
        _place(y, hit, pos, db_to_amp(rng.uniform(-2.0, 0.0)))
        if rng.random() < 0.25:
            _place(y, hit, pos + beat // 2, db_to_amp(rng.uniform(-6.0, -2.0)))
        pos += beat
    y += pink_noise(rng_np, n) * db_to_amp(-rng.uniform(55.0, 65.0))
    return sox_effects(y, ["highpass", "30"])


def gen_drums(rng, rng_np, n):
    beat, offset = _beat_grid(rng, n)
    kick = _kick_hit(rng, rng_np, int(0.6 * SR))
    sn_len = int(0.35 * SR)
    st = np.arange(sn_len) / SR
    snare = (np.sin(2 * np.pi * rng.uniform(170.0, 230.0) * st) * np.exp(-st / 0.05) * 0.6
             + noise_band(rng_np, sn_len, 800, 9000) * np.exp(-st / rng.uniform(0.09, 0.18)))
    hat_len = int(0.12 * SR)
    ht = np.arange(hat_len) / SR
    hat = noise_band(rng_np, hat_len, 6500, 16000) * np.exp(-ht / rng.uniform(0.015, 0.05))
    y = np.zeros(n)
    k_gain, s_gain, h_gain = 1.0, db_to_amp(rng.uniform(-4.0, 0.0)), db_to_amp(rng.uniform(-16.0, -8.0))
    pos, count = offset, 0
    while pos < n:
        _place(y, kick if count % 2 == 0 else snare, pos, k_gain if count % 2 == 0 else s_gain)
        _place(y, hat, pos, h_gain * db_to_amp(rng.uniform(-2.0, 0.0)))
        _place(y, hat, pos + beat // 2, h_gain * db_to_amp(rng.uniform(-6.0, -1.0)))
        pos += beat
        count += 1
    y += pink_noise(rng_np, n) * db_to_amp(-rng.uniform(55.0, 65.0))
    return sox_effects(y, ["highpass", "30", "reverb", str(rng.randint(15, 40)), "50", "80"])


def gen_pad(rng, rng_np, n, low_hz, high_hz):
    """Sustained chord of band-limited saw voices — a competing mid-range bed."""
    t = np.arange(n) / SR
    root = rng.uniform(low_hz, low_hz * 2)
    y = np.zeros(n)
    for interval in rng.choice(((0, 4, 7, 12), (0, 3, 7, 10), (0, 5, 9, 14), (0, 7, 12, 16))):
        f = root * 2.0 ** (interval / 12.0) * (1 + 0.002 * rng.uniform(-1, 1))
        for h in range(1, int(high_hz / f) + 1):
            y += np.sin(2 * np.pi * h * f * t + rng.uniform(0, 2 * np.pi)) / h
    swell = 0.7 + 0.3 * np.sin(2 * np.pi * rng.uniform(0.2, 0.6) * t + rng.uniform(0, 2 * np.pi))
    y *= swell
    return y / (np.sqrt(np.mean(y * y)) + 1e-12)


def gen_bass(rng, rng_np, n):
    t = np.arange(n) / SR
    f = rng.uniform(41.0, 82.0)
    y = np.zeros(n)
    for h in range(1, int(1200 / f) + 1):
        y += np.sin(2 * np.pi * h * f * t) / (h ** 1.3)
    env = np.ones(n)
    note = int(SR * rng.uniform(0.4, 0.8))
    for start in range(0, n, note):
        seg = min(note, n - start)
        env[start:start + seg] = np.exp(-np.arange(seg) / (SR * rng.uniform(0.3, 0.8)))
    y *= env
    return y / (np.sqrt(np.mean(y * y)) + 1e-12)


def make_masker(source, rng, rng_np, n, pools, split, tmpdir, tag):
    if source == "pastor-lav":
        if rng.random() < 0.5:
            voice = rng.choice(pools["voices"][split])
            return gen_speech(rng, rng_np, n, voice, pools["texts"][split], tmpdir, tag + "-m"), f"talker:{voice}"
        return gen_pad(rng, rng_np, n, 180.0, 2500.0), "pad"
    if source == "vocal":
        if rng.random() < 0.5:
            return gen_vocal(rng, rng_np, n), "second-vocal"
        return gen_pad(rng, rng_np, n, 180.0, 2500.0), "pad"
    if source == "kick":
        return gen_bass(rng, rng_np, n), "bass"
    return gen_pad(rng, rng_np, n, 150.0, 3000.0), "pad"


def base_effects(rng):
    """Mild, defect-free processing applied to EVERY clip (ok included) so
    "processed vs dry" is not a shortcut cue for either head."""
    fx = ["equalizer", str(rng.randint(200, 6000)), "1.0q", f"{rng.uniform(-2.0, 2.0):.2f}"]
    if rng.random() < 0.5:
        fx += ["compand", "0.01,0.2", "3:-60,-60,-20,-20,0,-10", "0", "-90", "0"]
    return fx


def harsh_effects(rng):
    return ["equalizer", str(rng.randint(2500, 5000)), f"{rng.uniform(0.8, 1.6):.2f}q", f"{rng.uniform(4.0, 10.0):.2f}"]


def boomy_effects(rng):
    fx = ["equalizer", str(rng.randint(70, 220)), f"{rng.uniform(0.7, 1.4):.2f}q", f"{rng.uniform(4.0, 10.0):.2f}"]
    if rng.random() < 0.5:
        fx += ["equalizer", str(rng.randint(250, 450)), "1.2q", f"{rng.uniform(4.0, 8.0):.2f}"]
    return fx


def over_compress(x, rng):
    """Heavy compand (fast attack, high ratio) then make-up drive into a hard
    clip — the squashed, low-crest sound of an over-worked channel/bus."""
    threshold = rng.uniform(-36.0, -22.0)
    ratio = rng.uniform(6.0, 20.0)
    drive_db = rng.uniform(0.0, 8.0)
    x = x * (db_to_amp(-1.0) / (np.max(np.abs(x)) + 1e-12))
    out_at_zero = threshold - threshold / ratio
    curve = f"6:-90,-90,{threshold:.1f},{threshold:.1f},0,{out_at_zero:.1f}"
    y = sox_effects(x, ["compand", "0.001,0.06", curve, "0", "-90", "0.005"])
    y = y * (db_to_amp(drive_db) / (np.max(np.abs(y)) + 1e-12))
    return np.clip(y, -1.0, 1.0), {"threshold_db": round(threshold, 2), "ratio": round(ratio, 2), "drive_db": round(drive_db, 2)}


def render_clip(dry, masker, condition, rng):
    params = {}
    x = dry / (np.sqrt(np.mean(dry * dry)) + 1e-12)
    if "masked" in CONDITIONS[condition]:
        rel_db = rng.uniform(-9.0, 0.0)
        x = x + masker * db_to_amp(rel_db)
        params["masker_rel_db"] = round(rel_db, 2)
    x = x * db_to_amp(-20.0)
    fx = base_effects(rng)
    if "harsh" in CONDITIONS[condition]:
        hfx = harsh_effects(rng)
        fx += hfx
        params["harsh_eq"] = hfx[1:]
    if "boomy" in CONDITIONS[condition]:
        bfx = boomy_effects(rng)
        fx += bfx
        params["boomy_eq"] = bfx
    params["base_fx"] = base_effects_summary(fx)
    x = sox_effects(x, fx)
    if "over-compressed" in CONDITIONS[condition]:
        x, oc = over_compress(x, rng)
        params["over_compress"] = oc
    target = rng.uniform(*TARGET_RMS_DBFS)
    params["target_rms_dbfs"] = round(target, 2)
    return normalize_level(x, target), params


def base_effects_summary(fx):
    return " ".join(fx)


def generate(out_dir, takes_per_source, seed, test_fraction=DEFAULT_TEST_FRACTION):
    clips_dir = os.path.join(out_dir, "wav")
    tmpdir = os.path.join(out_dir, "tmp")
    os.makedirs(clips_dir, exist_ok=True)
    os.makedirs(tmpdir, exist_ok=True)
    n = int(CLIP_SECONDS * SR)
    pools = {"voices": split_pool(VOICES, test_fraction, seed), "texts": split_pool(TEXTS, test_fraction, seed + 1)}
    manifest = {"seed": seed, "sample_rate": SR, "clip_seconds": CLIP_SECONDS, "takes_per_source": takes_per_source,
                "test_fraction": test_fraction, "pools": pools, "conditions": {k: list(v) for k, v in CONDITIONS.items()},
                "clips": []}
    t0 = time.time()
    for s_idx, source in enumerate(SOURCES):
        take_ids = [f"{source}-{k:03d}" for k in range(takes_per_source)]
        splits = split_takes(take_ids, test_fraction, seed + 100 + s_idx)
        for take in take_ids:
            split = splits[take]
            rng = random.Random(f"{seed}:{take}")
            rng_np = np.random.default_rng(abs(hash_take(seed, take)))
            meta = {}
            if source == "pastor-lav":
                voice = rng.choice(pools["voices"][split])
                dry = gen_speech(rng, rng_np, n, voice, pools["texts"][split], tmpdir, take)
                meta["voice"] = voice
            elif source == "vocal":
                dry = gen_vocal(rng, rng_np, n)
            elif source == "kick":
                dry = gen_kick(rng, rng_np, n)
            else:
                dry = gen_drums(rng, rng_np, n)
            masker, masker_kind = make_masker(source, rng, rng_np, n, pools, split, tmpdir, take)
            for condition in CONDITIONS:
                crng = random.Random(f"{seed}:{take}:{condition}")
                y, params = render_clip(dry, masker, condition, crng)
                if "masked" in CONDITIONS[condition]:
                    params["masker"] = masker_kind
                clip_id = f"{take}__{condition}"
                path = os.path.join(clips_dir, f"{clip_id}.wav")
                write_wav_mono(path, y)
                manifest["clips"].append({"id": clip_id, "path": path, "source": source, "take": take, "split": split,
                                          "condition": condition, "labels": encode_labels(condition),
                                          "params": params, **meta})
        print(f"generated {source}: {takes_per_source} takes ({time.time() - t0:.0f}s)", file=sys.stderr)
    with open(os.path.join(out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    return manifest


def hash_take(seed, take):
    h = 1469598103934665603
    for ch in f"{seed}:{take}":
        h = ((h ^ ord(ch)) * 1099511628211) % (1 << 63)
    return h


# ─── YAMNet embedding (LiteRT, imported lazily) ─────────────────────────────

class YamnetEmbedder:
    def __init__(self, model_path, threads=None):
        from ai_edge_litert.interpreter import Interpreter
        self.interpreter = Interpreter(model_path=model_path, num_threads=threads)
        self.input_index = self.interpreter.get_input_details()[0]["index"]
        outs = self.interpreter.get_output_details()
        self.embedding_index = next(d["index"] for d in outs if d["shape_signature"][-1] == 1024)
        self.allocated_len = None
        self.taps = decimate_taps()

    def embed16k(self, wave16k):
        x = np.asarray(wave16k, dtype=np.float32)
        if self.allocated_len != len(x):
            self.interpreter.resize_tensor_input(self.input_index, [len(x)], strict=False)
            self.interpreter.allocate_tensors()
            self.allocated_len = len(x)
        self.interpreter.set_tensor(self.input_index, x)
        self.interpreter.invoke()
        return self.interpreter.get_tensor(self.embedding_index).mean(axis=0)

    def embed48k(self, wave48k):
        return self.embed16k(decimate(wave48k, taps=self.taps))


def middle_block(x, rate=SR):
    n = int(BLOCK_SECONDS * rate)
    start = max(0, (len(x) - n) // 2)
    return x[start:start + n]


def embed(manifest_path, model_path, out_path, threads):
    with open(manifest_path) as f:
        manifest = json.load(f)
    t_load = time.perf_counter()
    model = YamnetEmbedder(model_path, threads)
    load_ms = (time.perf_counter() - t_load) * 1000
    ids, e3, e1, ms3, ms1 = [], [], [], [], []
    for clip in manifest["clips"]:
        x, rate = read_wav_mono(clip["path"])
        if rate != SR:
            raise ValueError(f"{clip['path']}: expected {SR} Hz, got {rate} — regenerate the set")
        t = time.perf_counter()
        e3.append(model.embed48k(x))
        ms3.append((time.perf_counter() - t) * 1000)
        one = middle_block(x)
        t = time.perf_counter()
        e1.append(model.embed48k(one))
        ms1.append((time.perf_counter() - t) * 1000)
        ids.append(clip["id"])
    np.savez(out_path, ids=np.array(ids), emb3=np.array(e3), emb1=np.array(e1),
             ms3=np.array(ms3), ms1=np.array(ms1), load_ms=np.array([load_ms]))
    print(json.dumps({"clips": len(ids), "load_ms": round(load_ms, 1), "embed_ms_3s": summarize(ms3),
                      "embed_ms_1s": summarize(ms1)}), file=sys.stderr)


def summarize(values):
    v = np.asarray(values, dtype=float)
    return {"n": int(len(v)), "mean": round(float(v.mean()), 3), "min": round(float(v.min()), 3),
            "p95": round(float(np.percentile(v, 95)), 3), "max": round(float(v.max()), 3)}


# ─── Evaluation ─────────────────────────────────────────────────────────────

def grouped_folds(groups, k, seed):
    uniq = sorted(set(groups))
    rng = random.Random(seed)
    rng.shuffle(uniq)
    fold_of = {g: i % k for i, g in enumerate(uniq)}
    return np.array([fold_of[g] for g in groups])


def select_l2(X, y, groups, seed):
    folds = grouped_folds(groups, INNER_FOLDS, seed)
    scores = {}
    for l2 in L2_GRID:
        f1s = []
        for k in range(INNER_FOLDS):
            tr, va = folds != k, folds == k
            mean, std = fit_standardizer(X[tr])
            w = fit_logistic(apply_standardizer(X[tr], mean, std), y[tr], l2, balanced_weights(y[tr]))
            pred = predict_logistic(w, apply_standardizer(X[va], mean, std)) >= DECISION_THRESHOLD
            f1s.append(prf(list(y[va]), list(pred))["f1"])
        scores[l2] = float(np.mean(f1s))
    best = max(L2_GRID, key=lambda v: (scores[v], v))
    return best, scores


def train_heads(X_tr, Y_tr, groups_tr, seed):
    heads = []
    for j, label in enumerate(DEFECT_LABELS):
        y = Y_tr[:, j]
        l2, scores = select_l2(X_tr, y, groups_tr, seed + j)
        mean, std = fit_standardizer(X_tr)
        w = fit_logistic(apply_standardizer(X_tr, mean, std), y, l2, balanced_weights(y))
        heads.append({"label": label, "l2": l2, "cv_f1": scores, "mean": mean, "std": std, "w": w})
    return heads


def predict_heads(heads, X):
    cols = [predict_logistic(h["w"], apply_standardizer(X, h["mean"], h["std"])) >= DECISION_THRESHOLD for h in heads]
    defects = np.stack(cols, axis=1).astype(int)
    ok = (defects.sum(axis=1) == 0).astype(int)
    return np.hstack([defects, ok[:, None]])


def label_metrics(Y, P):
    return {label: prf(list(Y[:, j]), list(P[:, j])) for j, label in enumerate(ALL_LABELS)}


def macro_defect_f1(metrics):
    return float(np.mean([metrics[l]["f1"] for l in DEFECT_LABELS]))


def bootstrap_f1_diff(Y, P_a, P_b, groups, seed):
    """Take-level bootstrap of F1(a) - F1(b) per label: 95% CI."""
    uniq = sorted(set(groups))
    idx_of = {g: np.where(np.array(groups) == g)[0] for g in uniq}
    rng = np.random.default_rng(seed)
    diffs = {label: [] for label in ALL_LABELS}
    for _ in range(BOOTSTRAP_RESAMPLES):
        pick = np.concatenate([idx_of[uniq[i]] for i in rng.integers(0, len(uniq), len(uniq))])
        for j, label in enumerate(ALL_LABELS):
            fa = prf(list(Y[pick, j]), list(P_a[pick, j]))["f1"]
            fb = prf(list(Y[pick, j]), list(P_b[pick, j]))["f1"]
            diffs[label].append(fa - fb)
    out = {}
    for label, d in diffs.items():
        d = np.array(d)
        out[label] = {"mean": float(d.mean()), "lo": float(np.percentile(d, 2.5)), "hi": float(np.percentile(d, 97.5))}
    return out


def masker_kind(clip):
    """Coarse masker family of a clip ("talker", "pad", "second-vocal",
    "bass"), or None when the clip is not masked."""
    kind = clip.get("params", {}).get("masker")
    return kind.split(":", 1)[0] if kind else None


def masked_recall_by_masker(kinds, conditions, pred_masked):
    """Recall of the masked head split by masker family, on masked-only clips."""
    out = {}
    for kind, cond, pred in zip(kinds, conditions, pred_masked):
        if cond != "masked" or kind is None:
            continue
        row = out.setdefault(kind, {"n": 0, "hit": 0})
        row["n"] += 1
        row["hit"] += int(bool(pred))
    return {k: {**v, "recall": v["hit"] / v["n"]} for k, v in sorted(out.items())}


def time_head(heads, x, reps=2000):
    t = time.perf_counter()
    for _ in range(reps):
        predict_heads(heads, x[None, :])
    return (time.perf_counter() - t) * 1000 / reps


def load_dsp(path):
    rows = {}
    with open(path) as f:
        for line in f:
            if line.strip():
                r = json.loads(line)
                rows[r["id"]] = r
    return rows


def evaluate(manifest_path, dsp_path, emb_path, out_path):
    with open(manifest_path) as f:
        manifest = json.load(f)
    clips = manifest["clips"]
    dsp = load_dsp(dsp_path)
    emb = np.load(emb_path)
    emb_row = {cid: i for i, cid in enumerate(emb["ids"].tolist())}
    seed = manifest["seed"]
    Y = np.array([c["labels"] for c in clips])
    split = np.array([c["split"] for c in clips])
    groups = [c["take"] for c in clips]
    conds = [c["condition"] for c in clips]
    sources = np.array([c["source"] for c in clips])
    tr, te = split == "train", split == "test"
    groups_tr = [g for g, m in zip(groups, tr) if m]
    groups_te = [g for g, m in zip(groups, te) if m]
    conds_te = [c for c, m in zip(conds, te) if m]

    feats = {
        "dsp_3s": np.array([dsp_vector(dsp[c["id"]]["chain3"]) for c in clips]),
        "dsp_3s_whole": np.array([dsp_vector([dsp[c["id"]]["whole3"]]) for c in clips]),
        "dsp_1s": np.array([dsp_vector([dsp[c["id"]]["single1"]]) for c in clips]),
        "yamnet_3s": emb["emb3"][[emb_row[c["id"]] for c in clips]],
        "yamnet_1s": emb["emb1"][[emb_row[c["id"]] for c in clips]],
    }
    null_counts = {name: int(np.isnan(feats["dsp_3s"][:, j]).sum()) for j, name in enumerate(DSP_FEATURES)}
    null_counts_1s = {name: int(np.isnan(feats["dsp_1s"][:, j]).sum()) for j, name in enumerate(DSP_FEATURES)}

    results = {"counts": {"clips": len(clips), "train_clips": int(tr.sum()), "test_clips": int(te.sum()),
                          "train_takes": len(set(groups_tr)), "test_takes": len(set(groups_te)),
                          "per_source_test_takes": {s: len({g for g, m, src in zip(groups, te, sources) if m and src == s}) for s in SOURCES}},
               "dsp_nulls_3s": null_counts, "dsp_nulls_1s": null_counts_1s, "arms": {}}

    majority = np.tile((Y[tr].mean(axis=0) >= 0.5).astype(int), (int(te.sum()), 1))
    results["arms"]["majority"] = {"metrics": label_metrics(Y[te], majority)}
    results["arms"]["majority"]["macro_defect_f1"] = macro_defect_f1(results["arms"]["majority"]["metrics"])

    stumps = [best_stump(feats["dsp_3s"][tr], Y[tr][:, j], DSP_FEATURES) for j in range(len(DEFECT_LABELS))]
    stump_pred = np.stack([apply_stump(s, feats["dsp_3s"][te]) for s in stumps], axis=1).astype(int)
    stump_pred = np.hstack([stump_pred, (stump_pred.sum(axis=1) == 0).astype(int)[:, None]])
    results["arms"]["dsp_stump_rule"] = {"rules": stumps, "metrics": label_metrics(Y[te], stump_pred),
                                         "oc_harsh_confusion": oc_harsh_confusion(conds_te, stump_pred[:, 0], stump_pred[:, 1])}
    results["arms"]["dsp_stump_rule"]["macro_defect_f1"] = macro_defect_f1(results["arms"]["dsp_stump_rule"]["metrics"])
    results["arms"]["dsp_stump_rule"]["cross_confusion_rate"] = cross_confusion_rate(results["arms"]["dsp_stump_rule"]["oc_harsh_confusion"])

    masker_te = [masker_kind(c) for c, m in zip(clips, te) if m]
    arms = [(name, X, False) for name, X in feats.items()]
    arms += [("dsp_3s_per_source", feats["dsp_3s"], True), ("yamnet_3s_per_source", feats["yamnet_3s"], True)]
    preds = {}
    for name, X, per_source_heads in arms:
        t = time.perf_counter()
        if per_source_heads:
            P = np.zeros((int(te.sum()), len(ALL_LABELS)), dtype=int)
            src_te = sources[te]
            for s in SOURCES:
                ms_tr = tr & (sources == s)
                g_tr = [g for g, m in zip(groups, ms_tr) if m]
                heads = train_heads(X[ms_tr], Y[ms_tr], g_tr, seed)
                P[src_te == s] = predict_heads(heads, X[te & (sources == s)])
        else:
            heads = train_heads(X[tr], Y[tr], groups_tr, seed)
            P = predict_heads(heads, X[te])
        train_s = time.perf_counter() - t
        preds[name] = P
        metrics = label_metrics(Y[te], P)
        conf = oc_harsh_confusion(conds_te, P[:, 0], P[:, 1])
        per_source = {}
        for s in SOURCES:
            m = sources[te] == s
            per_source[s] = {label: round(v["f1"], 3) for label, v in label_metrics(Y[te][m], P[m]).items()}
        cond_rows = {}
        for c in CONDITIONS:
            m = np.array([x == c for x in conds_te])
            cond_rows[c] = {label: int(P[m, j].sum()) for j, label in enumerate(ALL_LABELS)}
            cond_rows[c]["n"] = int(m.sum())
            cond_rows[c]["exact_set_match"] = int((P[m] == Y[te][m]).all(axis=1).sum())
        results["arms"][name] = {
            "metrics": metrics, "macro_defect_f1": macro_defect_f1(metrics),
            "exact_match": float((P == Y[te]).all(axis=1).mean()),
            "oc_harsh_confusion": conf, "cross_confusion_rate": cross_confusion_rate(conf),
            "per_source_f1": per_source, "condition_x_predicted": cond_rows,
            "masked_recall_by_masker": masked_recall_by_masker(masker_te, conds_te, P[:, DEFECT_LABELS.index("masked")]),
            "per_source_heads": per_source_heads,
            "l2": {h["label"]: h["l2"] for h in heads}, "train_seconds": round(train_s, 2),
            "head_ms_per_clip": round(time_head(heads, X[te][0]), 4), "dim": int(X.shape[1]),
        }
    results["bootstrap_yamnet_minus_dsp_3s"] = bootstrap_f1_diff(Y[te], preds["yamnet_3s"], preds["dsp_3s"], groups_te, seed)
    results["bootstrap_yamnet_minus_dsp_1s"] = bootstrap_f1_diff(Y[te], preds["yamnet_1s"], preds["dsp_1s"], groups_te, seed + 1)
    results["bootstrap_yamnet_minus_dsp_3s_per_source"] = bootstrap_f1_diff(Y[te], preds["yamnet_3s_per_source"], preds["dsp_3s_per_source"], groups_te, seed + 2)
    results["embed_latency_ms"] = {"load_ms": float(emb["load_ms"][0]), "clip_3s": summarize(emb["ms3"]), "clip_1s": summarize(emb["ms1"])}
    with open(out_path, "w") as f:
        json.dump(results, f, indent=1, default=float)
    return results


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("generate")
    g.add_argument("--out", required=True)
    g.add_argument("--takes", type=int, default=DEFAULT_TAKES_PER_SOURCE)
    g.add_argument("--seed", type=int, default=DEFAULT_SEED)
    e = sub.add_parser("embed")
    e.add_argument("--manifest", required=True)
    e.add_argument("--model", required=True)
    e.add_argument("--out", required=True)
    e.add_argument("--threads", type=int, default=None)
    v = sub.add_parser("evaluate")
    v.add_argument("--manifest", required=True)
    v.add_argument("--dsp", required=True)
    v.add_argument("--emb", required=True)
    v.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if args.cmd == "generate":
        m = generate(args.out, args.takes, args.seed)
        print(json.dumps({"clips": len(m["clips"])}))
    elif args.cmd == "embed":
        embed(args.manifest, args.model, args.out, args.threads)
    else:
        r = evaluate(args.manifest, args.dsp, args.emb, args.out)
        print(json.dumps({k: r["arms"][k]["macro_defect_f1"] for k in r["arms"]}, indent=1))


if __name__ == "__main__":
    main()
