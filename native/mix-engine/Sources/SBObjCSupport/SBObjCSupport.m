// SPDX-License-Identifier: MIT
#import "SBObjCSupport.h"
#include <signal.h>

BOOL SBTryObjC(void (NS_NOESCAPE ^block)(void), NSError **error) {
    @try {
        block();
        return YES;
    } @catch (NSException *exception) {
        if (error) {
            NSString *reason = exception.reason ?: exception.name;
            *error = [NSError errorWithDomain:@"SBObjCException" code:1
                                     userInfo:@{NSLocalizedDescriptionKey: reason}];
        }
        return NO;
    }
}

static volatile sig_atomic_t sbCancel = 0;

static void sbOnSignal(int sig) {
    (void)sig;
    sbCancel = 1;
}

void SBInstallCancelHandlers(void) {
    struct sigaction sa;
    sa.sa_handler = sbOnSignal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
}

BOOL SBCancelRequested(void) { return sbCancel != 0; }
void SBRequestCancel(void) { sbCancel = 1; }
void SBResetCancel(void) { sbCancel = 0; }

// ── Live engine (ADR-0174) ───────────────────────────────────────────────
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <mach/mach_time.h>

struct SBRing {
    float *data;
    size_t capacity;
    _Atomic size_t head; // total floats written
    _Atomic size_t tail; // total floats read
};

SBRing *SBRingCreate(size_t capacity) {
    SBRing *r = calloc(1, sizeof(SBRing));
    r->data = calloc(capacity, sizeof(float));
    r->capacity = capacity;
    atomic_init(&r->head, 0);
    atomic_init(&r->tail, 0);
    return r;
}

void SBRingDestroy(SBRing *r) {
    free(r->data);
    free(r);
}

size_t SBRingCapacity(const SBRing *r) { return r->capacity; }

size_t SBRingAvailable(const SBRing *r) {
    size_t head = atomic_load_explicit(&((SBRing *)r)->head, memory_order_acquire);
    size_t tail = atomic_load_explicit(&((SBRing *)r)->tail, memory_order_acquire);
    return head - tail;
}

size_t SBRingFree(const SBRing *r) { return r->capacity - SBRingAvailable(r); }

static BOOL sbRingPut(SBRing *r, const float *src, size_t count) {
    size_t head = atomic_load_explicit(&r->head, memory_order_relaxed);
    size_t tail = atomic_load_explicit(&r->tail, memory_order_acquire);
    if (r->capacity - (head - tail) < count) return NO;
    size_t at = head % r->capacity;
    size_t first = count < r->capacity - at ? count : r->capacity - at;
    if (src) {
        memcpy(r->data + at, src, first * sizeof(float));
        memcpy(r->data, src + first, (count - first) * sizeof(float));
    } else {
        memset(r->data + at, 0, first * sizeof(float));
        memset(r->data, 0, (count - first) * sizeof(float));
    }
    atomic_store_explicit(&r->head, head + count, memory_order_release);
    return YES;
}

BOOL SBRingWrite(SBRing *r, const float *src, size_t count) { return sbRingPut(r, src, count); }
BOOL SBRingWriteZeros(SBRing *r, size_t count) { return sbRingPut(r, NULL, count); }

size_t SBRingRead(SBRing *r, float *dst, size_t max) {
    size_t tail = atomic_load_explicit(&r->tail, memory_order_relaxed);
    size_t head = atomic_load_explicit(&r->head, memory_order_acquire);
    size_t n = head - tail < max ? head - tail : max;
    size_t at = tail % r->capacity;
    size_t first = n < r->capacity - at ? n : r->capacity - at;
    memcpy(dst, r->data + at, first * sizeof(float));
    memcpy(dst + first, r->data, (n - first) * sizeof(float));
    atomic_store_explicit(&r->tail, tail + n, memory_order_release);
    return n;
}

// Load is kept as parts per million so it fits an atomic integer.
static const double sbPpm = 1e6;

struct SBLiveStats {
    _Atomic uint64_t callbacks, overloads, renderErrors, droppedFrames;
    _Atomic uint64_t busyTotal, periodTotal, busyWindow, periodWindow;
    _Atomic uint64_t peakPpm, windowPeakPpm;
};

SBLiveStats *SBLiveStatsCreate(void) { return calloc(1, sizeof(SBLiveStats)); }
void SBLiveStatsDestroy(SBLiveStats *s) { free(s); }

static void sbMax(_Atomic uint64_t *slot, uint64_t v) {
    uint64_t cur = atomic_load_explicit(slot, memory_order_relaxed);
    while (v > cur && !atomic_compare_exchange_weak_explicit(slot, &cur, v, memory_order_relaxed, memory_order_relaxed)) {}
}

void SBLiveStatsAddCallback(SBLiveStats *s, uint64_t busy, uint64_t period) {
    atomic_fetch_add_explicit(&s->callbacks, 1, memory_order_relaxed);
    atomic_fetch_add_explicit(&s->busyTotal, busy, memory_order_relaxed);
    atomic_fetch_add_explicit(&s->periodTotal, period, memory_order_relaxed);
    atomic_fetch_add_explicit(&s->busyWindow, busy, memory_order_relaxed);
    atomic_fetch_add_explicit(&s->periodWindow, period, memory_order_relaxed);
    if (period > 0) {
        uint64_t ppm = (uint64_t)((double)busy / (double)period * sbPpm);
        sbMax(&s->peakPpm, ppm);
        sbMax(&s->windowPeakPpm, ppm);
    }
}

void SBLiveStatsAddOverload(SBLiveStats *s) { atomic_fetch_add_explicit(&s->overloads, 1, memory_order_relaxed); }
void SBLiveStatsAddRenderError(SBLiveStats *s) { atomic_fetch_add_explicit(&s->renderErrors, 1, memory_order_relaxed); }
void SBLiveStatsAddDropped(SBLiveStats *s, uint64_t frames) { atomic_fetch_add_explicit(&s->droppedFrames, frames, memory_order_relaxed); }

static double sbRatio(uint64_t a, uint64_t b) { return b == 0 ? 0 : (double)a / (double)b; }

SBLiveStatsSnapshot SBLiveStatsRead(SBLiveStats *s, BOOL resetWindow) {
    SBLiveStatsSnapshot out;
    out.callbacks = atomic_load(&s->callbacks);
    out.overloads = atomic_load(&s->overloads);
    out.renderErrors = atomic_load(&s->renderErrors);
    out.droppedFrames = atomic_load(&s->droppedFrames);
    out.totalLoad = sbRatio(atomic_load(&s->busyTotal), atomic_load(&s->periodTotal));
    out.peakLoad = (double)atomic_load(&s->peakPpm) / sbPpm;
    if (resetWindow) {
        uint64_t busy = atomic_exchange(&s->busyWindow, 0);
        uint64_t period = atomic_exchange(&s->periodWindow, 0);
        out.windowLoad = sbRatio(busy, period);
        out.windowPeakLoad = (double)atomic_exchange(&s->windowPeakPpm, 0) / sbPpm;
    } else {
        out.windowLoad = sbRatio(atomic_load(&s->busyWindow), atomic_load(&s->periodWindow));
        out.windowPeakLoad = (double)atomic_load(&s->windowPeakPpm) / sbPpm;
    }
    return out;
}

struct SBSlot {
    _Atomic(void *) value;
    _Atomic int busy;
};

SBSlot *SBSlotCreate(void) { return calloc(1, sizeof(SBSlot)); }
void SBSlotDestroy(SBSlot *slot) { free(slot); }

void *SBSlotAcquire(SBSlot *slot) {
    atomic_store_explicit(&slot->busy, 1, memory_order_seq_cst);
    return atomic_load_explicit(&slot->value, memory_order_seq_cst);
}

void SBSlotRelease(SBSlot *slot) { atomic_store_explicit(&slot->busy, 0, memory_order_release); }

void SBSlotStore(SBSlot *slot, void *value) { atomic_store_explicit(&slot->value, value, memory_order_seq_cst); }

BOOL SBSlotWaitIdle(SBSlot *slot, uint32_t timeoutMs) {
    for (uint32_t waited = 0; waited <= timeoutMs; waited++) {
        if (atomic_load_explicit(&slot->busy, memory_order_acquire) == 0) return YES;
        usleep(1000);
    }
    return NO;
}

uint64_t SBNowNanos(void) {
    static mach_timebase_info_data_t tb;
    if (tb.denom == 0) mach_timebase_info(&tb);
    return mach_absolute_time() * tb.numer / tb.denom;
}
