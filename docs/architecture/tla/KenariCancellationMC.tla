---- MODULE KenariCancellationMC ----
EXTENDS KenariCancellation
BridgeLeakMode == "BridgeLeak"
BufferedChunkPulledMode == "BufferedChunkPulled"
CancelSkipsSignalMode == "CancelSkipsSignal"
LateCancelSetsSignalMode == "LateCancelSetsSignal"
DropsTimeoutMode == "DropsTimeout"
StartReadUnguardedMode == "StartReadUnguarded"
TimeoutSkipsSignalMode == "TimeoutSkipsSignal"
BuildAfterCancelMode == "BuildAfterCancel"
ReportAfterTimeoutMode == "ReportAfterTimeout"
ReportAfterCancelMode == "ReportAfterCancel"
====
