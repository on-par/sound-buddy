// SPDX-License-Identifier: MIT
// Small Objective-C/C shims the Swift engine needs (#1936).
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/// Runs `block`, converting an Objective-C exception (AVAudioEngine raises
/// them for bad connections/formats) into an NSError Swift can handle.
BOOL SBTryObjC(void (NS_NOESCAPE ^block)(void), NSError *_Nullable *_Nullable error);

/// Installs async-signal-safe SIGTERM/SIGINT handlers that only set a flag;
/// the render loop polls SBCancelRequested() between chunks.
void SBInstallCancelHandlers(void);
BOOL SBCancelRequested(void);
void SBRequestCancel(void);
void SBResetCancel(void);

// ── Live engine (ADR-0174): lock-free pieces the real-time I/O thread uses.

/// Single-producer / single-consumer ring of floats. The I/O thread writes
/// whole frames (all-or-nothing); the disk writer thread reads them.
typedef struct SBRing SBRing;
SBRing *SBRingCreate(size_t capacity);
void SBRingDestroy(SBRing *ring);
size_t SBRingCapacity(const SBRing *ring);
size_t SBRingFree(const SBRing *ring);
size_t SBRingAvailable(const SBRing *ring);
/// Writes all `count` floats or nothing; returns whether it wrote.
BOOL SBRingWrite(SBRing *ring, const float *src, size_t count);
/// Writes `count` zeros or nothing.
BOOL SBRingWriteZeros(SBRing *ring, size_t count);
/// Reads up to `max` floats; returns how many.
size_t SBRingRead(SBRing *ring, float *dst, size_t max);

/// Counters the I/O thread bumps and the writer thread reads.
typedef struct SBLiveStats SBLiveStats;
typedef struct {
    uint64_t callbacks;
    uint64_t overloads;
    uint64_t renderErrors;
    uint64_t droppedFrames;
    /// Busy time / period over the whole run, and since the last window reset.
    double totalLoad;
    double windowLoad;
    double windowPeakLoad;
    double peakLoad;
} SBLiveStatsSnapshot;
SBLiveStats *SBLiveStatsCreate(void);
void SBLiveStatsDestroy(SBLiveStats *stats);
void SBLiveStatsAddCallback(SBLiveStats *stats, uint64_t busyNanos, uint64_t periodNanos);
void SBLiveStatsAddOverload(SBLiveStats *stats);
void SBLiveStatsAddRenderError(SBLiveStats *stats);
void SBLiveStatsAddDropped(SBLiveStats *stats, uint64_t frames);
/// Copies the counters; `resetWindow` starts a new load window.
SBLiveStatsSnapshot SBLiveStatsRead(SBLiveStats *stats, BOOL resetWindow);

/// One pointer the I/O thread borrows per cycle while a control thread may
/// swap it (a live mix rebuild). After a swap, SBSlotWaitIdle returns once
/// no cycle still holds the old pointer.
typedef struct SBSlot SBSlot;
SBSlot *SBSlotCreate(void);
void SBSlotDestroy(SBSlot *slot);
void *_Nullable SBSlotAcquire(SBSlot *slot);
void SBSlotRelease(SBSlot *slot);
void SBSlotStore(SBSlot *slot, void *_Nullable value);
/// Waits (sleeping 1 ms at a time) until no cycle is inside; NO on timeout.
BOOL SBSlotWaitIdle(SBSlot *slot, uint32_t timeoutMs);

/// Nanoseconds on the monotonic clock (mach_absolute_time, converted).
uint64_t SBNowNanos(void);

NS_ASSUME_NONNULL_END
