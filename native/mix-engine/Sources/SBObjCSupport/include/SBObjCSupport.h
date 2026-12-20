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

NS_ASSUME_NONNULL_END
