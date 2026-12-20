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
