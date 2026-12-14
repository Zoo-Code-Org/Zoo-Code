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
\* Review #2762 through 293de2b9d6 #12: gap 1. Path resolution is an oracle in this lock model.
\* The native relative-link test failed before resolving the physical parent and passes after it.
\* The model cannot parse native paths. Expect unchanged four-state lock results; no new model defect expected.
\* This model does not prove the code. Cost: one regression test and one path expression.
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
