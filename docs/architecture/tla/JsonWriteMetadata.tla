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
\* Review #2762 through 293de2b9d6 #5, #14, #17: added 2, gap 1 (native mode and link errors need tests).
\* Expect: a path outside the workspace cannot be replaced; a read-only target is flushed before mode restore.
\* Resolved containment is an oracle. A changed symlink during path resolution remains outside scope.
\* Source: project Hub, installer, and open-settings writes pass allowedRoot. Sink: safeWriteJson replacement.
\* Result: fixed passes in 2 states; all five failure variants fail. Cost: two input predicates, no extra fixed states.
\* Simplification: Replace was one step over oracle inputs with no order. Each latch is now a named constant ASSUME.
\* Expect: fixed passes in 0 states. Each of the five variants fails on its own named assumption.
\* Result: fixed passes in 0 states. Each variant fails only on its target assumption. Cost: one agent. No new defect found.
CONSTANTS GuardRoot, FlushBeforeMode
CONSTANTS PreserveMode, FollowLink, SkipMerge
ASSUME WorkspaceOnly == \A inside \in BOOLEAN : inside \/ GuardRoot
ASSUME Flushed == \A restricted \in BOOLEAN : ~restricted \/ FlushBeforeMode
ASSUME KeepMode == \A restricted, unchanged \in BOOLEAN : ~restricted \/ PreserveMode \/ (unchanged /\ SkipMerge)
ASSUME KeepLink == \A linked, unchanged \in BOOLEAN : ~linked \/ FollowLink \/ (unchanged /\ SkipMerge)
ASSUME SkipUnchanged == \A unchanged \in BOOLEAN : ~unchanged \/ SkipMerge
====
