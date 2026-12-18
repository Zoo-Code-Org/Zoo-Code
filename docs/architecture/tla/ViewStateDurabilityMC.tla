---- MODULE ViewStateDurabilityMC ----
\* Model-checking settings for ViewStateDurability. Each variant cfg maps Mode to one sabotage below.
EXTENDS ViewStateDurability

NoFreshReadMergeMode == "NoFreshReadMerge"
PruneOldestMode == "PruneOldest"
CorruptPassesGuardMode == "CorruptPassesGuard"
NoSerializeMode == "NoSerialize"

====
