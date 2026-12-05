---- MODULE JsonWriteMetadata ----
\* Source: safeWriteJson reads a path, mode, and merge result. Sink: replacement metadata.
\* Failure: replacement changes permissions, replaces a link, or writes unchanged data.
\* Property test: utils/__tests__/safeWriteJson.metadata.test.ts.
\* Review #2762: added 2 (#14, #16), covered 0, gap 1 (concurrent link changes).
\* Replay: old code fails mode, link, and unchanged-merge cases; the fix passes.
\* Expect: fixed checks pass and each retained guard-removal check fails.
\* Cost: one agent; split from independent projections of the 192-state model.
\* Result: fixed passes in 2 states; all 3 failure variants fail. No new defect found.
\* Prior review or proposal came before these invariants.
\* This model does not prove the code. No new production change is included.
EXTENDS Naturals, FiniteSets
CONSTANTS PreserveMode, FollowLink, SkipMerge
VARIABLES phase, modeKept, linkKept, unchangedKept
vars == <<phase, modeKept, linkKept, unchangedKept>>
Init == phase = "read" /\ modeKept = TRUE /\ linkKept = TRUE /\ unchangedKept = TRUE
Replace ==
    /\ phase = "read" /\ phase' = "done"

    /\ \E restricted \in BOOLEAN, linked \in BOOLEAN, unchanged \in BOOLEAN :
        /\ modeKept' = (~restricted \/ PreserveMode \/ (unchanged /\ SkipMerge))
        /\ linkKept' = (~linked \/ FollowLink \/ (unchanged /\ SkipMerge))
        /\ unchangedKept' = (~unchanged \/ SkipMerge)
Next == Replace
Spec == Init /\ [][Next]_vars
KeepMode == modeKept
KeepLink == linkKept
SkipUnchanged == unchangedKept
====
