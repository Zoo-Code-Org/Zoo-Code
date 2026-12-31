---- MODULE OpenRouterCancellationMC ----
EXTENDS OpenRouterCancellation
FixedMode == "Fixed"
AllowSdkCallAfterAbortMode == "AllowSdkCallAfterAbort"
LookupNotRacedMode == "LookupNotRaced"
YieldAfterAbortMode == "YieldAfterAbort"
SilentStreamReturnMode == "SilentStreamReturn"
BridgeLeakMode == "BridgeLeak"
NoTeardownAbortMode == "NoTeardownAbort"
====
