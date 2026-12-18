---- MODULE TaskHistoryDeleteMC ----
EXTENDS TaskHistoryDelete
BlockedStageDropsCacheMode == "BlockedStageDropsCache"
DeleteBesideForeignLockMode == "DeleteBesideForeignLock"
SweepAfterUnlinkMode == "SweepAfterUnlink"
VerdictFromErrnoMode == "VerdictFromErrno"
====
