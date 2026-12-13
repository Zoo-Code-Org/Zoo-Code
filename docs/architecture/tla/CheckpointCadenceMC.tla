---- MODULE CheckpointCadenceMC ----
EXTENDS CheckpointCadence
BaselineBroadcastsMode == "BaselineBroadcasts"
BaselineTwiceOnResumeMode == "BaselineTwiceOnResume"
CheckpointOnFailureMode == "CheckpointOnFailure"
PatchPerFileCheckpointsMode == "PatchPerFileCheckpoints"
ReaderDefaultDriftMode == "ReaderDefaultDrift"
ReaderTreatsUnsetAsOffMode == "ReaderTreatsUnsetAsOff"
SkipSecondBroadcastMode == "SkipSecondBroadcast"
====
