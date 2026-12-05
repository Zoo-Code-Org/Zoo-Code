---- MODULE JsonFileLockIdentity ----
\* Source: resolveFileLockPath. Sink: acquireFileLock and write, delete, and recovery paths.
\* Failure: operations on one stable file alias use different locks and overlap.
\* Property test: utils/__tests__/jsonFileLockIdentity.test.ts.
\* Follow-up to #2762: added 1, covered 0, gap 0. This was a supplied observation.
\* Replay: four leaf-link cases failed before the fix; all alias cases pass after it.
\* Path resolution is an oracle. Concurrent link changes remain outside scope.
\* Expect: fixed checks pass and each retained guard-removal check fails.
\* Cost: one agent; split from independent projections of the 192-state model.
\* Result: fixed passes in 4 states; all 1 failure variants fail. No new defect found.
\* Prior review or proposal came before these invariants.
\* This model does not prove the code. No new production change is included.
EXTENDS Naturals, FiniteSets
CONSTANTS CanonicalLocks
VARIABLES active
vars == <<active>>
Operations == {"write", "delete", "recover"}
LockKey(op) == IF CanonicalLocks \/ op = "write" THEN "real" ELSE "alias"
Init == active = {}
Acquire ==
    /\ \E op \in Operations \ active :
        /\ \A peer \in active : LockKey(peer) # LockKey(op)
        /\ active' = active \cup {op}

Release ==
    /\ \E op \in active : active' = active \ {op}

Next == Acquire \/ Release
Spec == Init /\ [][Next]_vars
SameFileSerialized == Cardinality(active) <= 1
====
