---- MODULE AbortBridgeMC ----
\* Model-checking settings for AbortBridge: one mode constant per non-default variant.
\* The base config uses the spec default "Fixed"; variant configs assign the modes below.

EXTENDS AbortBridge

UnfixedMode == "Unfixed"
NotifyFirstMode == "NotifyFirst"
SwallowAbortMode == "SwallowAbort"
DoubleRunMode == "DoubleRun"
DetachSkippedMode == "DetachSkipped"
SkipAfterCallerAbortMode == "SkipAfterCallerAbort"
PreAbortedSkipsHookMode == "PreAbortedSkipsHook"
====
