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
\* This model does not prove the code.
EXTENDS Naturals, FiniteSets
\* Review #2762 through 293de2b9d6 #5, #14, #17: added 2, gap 1 (native mode and link errors need tests).
\* Expect: a path outside the workspace cannot be replaced; a read-only target is flushed before mode restore.
\* Resolved containment is an oracle. A changed symlink during path resolution remains outside scope.
\* Source: project Hub, installer, and open-settings writes pass allowedRoot. Sink: safeWriteJson replacement.
\* Result: fixed passes in 2 states; all five failure variants fail. Cost: two input predicates, no extra fixed states.
CONSTANTS GuardRoot, FlushBeforeMode
CONSTANTS PreserveMode, FollowLink, SkipMerge
VARIABLES phase, modeKept, linkKept, unchangedKept, boundaryKept, flushed
vars == <<phase, modeKept, linkKept, unchangedKept, boundaryKept, flushed>>
Init == boundaryKept = TRUE /\ flushed = TRUE /\ phase = "read" /\ modeKept = TRUE /\ linkKept = TRUE /\ unchangedKept = TRUE
Replace ==
    /\ phase = "read" /\ phase' = "done"

    /\ \E restricted \in BOOLEAN, linked \in BOOLEAN, unchanged \in BOOLEAN, inside \in BOOLEAN :
        /\ boundaryKept' = (inside \/ GuardRoot)
        /\ flushed' = (~restricted \/ FlushBeforeMode)
        /\ modeKept' = (~restricted \/ PreserveMode \/ (unchanged /\ SkipMerge))
        /\ linkKept' = (~linked \/ FollowLink \/ (unchanged /\ SkipMerge))
        /\ unchangedKept' = (~unchanged \/ SkipMerge)
Next == Replace
Spec == Init /\ [][Next]_vars
WorkspaceOnly == boundaryKept
Flushed == flushed
KeepMode == modeKept
KeepLink == linkKept
SkipUnchanged == unchangedKept
====
