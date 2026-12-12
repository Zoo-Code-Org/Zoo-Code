---- MODULE AskTsIdentityMC ----
\* Model-checking settings for AskTsIdentity.
\* Source: Next in AskTsIdentity. Sink: MCSpec and the TLC configs.
\* Failure: a model limit changes the shared transition rules.
\* Keep limits here. The core has no finite cap.
\* Expected: the base config passes. Each sabotage config fails one named invariant.
\* MCNext bounds the trace. It does not add a production guard.
\* MCInit keeps the fresh start. The resumed start needs the floor seed.
\* Each override replaces one guard or effect from AskTsIdentity.
\* The clock domain lives here. The core spec holds no finite values.
\* FloorUnion is the base set of floors. Fresh means no restored rows.
\* Sabotage configs set FloorDomain to one value or one stale set.
\* Zero marks a fresh task. A value in Clocks marks a resumed task.
\* Rewind configs check the edit boundary. Fixed holds. Old fails.

EXTENDS AskTsIdentity

CONSTANTS MaxAllocs

SmallClocks == {1, 2, 3}

FreshFloor == {0}
ResumedFloor == Clocks
FullFloor == {0} \cup Clocks

MCSpec == Init /\ [][Next /\ Len(allocs') <= MaxAllocs]_vars

\* Plain: each allocation reads the wall clock alone. The guard is gone.
PlainTs == now
PlainSayTs == now
PlainSupersedeTs == now

\* AskOnlyGuard: the ask writer keeps the guard. Say and supersede lose it.
AskOnlySayTs == now
AskOnlySupersedeTs == now

\* NoGuardSupersede: ask and say keep the guard. Supersede loses it.
UnguardedSupersedeTs == now

\* NoSeed: a resumed task forgets the restored floor.
NoFloorSeed(f) == 0

\* OldBoundary: the boundary keeps the raw-tick turn too.
OldRewindBoundary(chatTs, apiTs) == apiTs <= chatTs

====
