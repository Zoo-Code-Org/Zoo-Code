---- MODULE JsonWriteMetadata ----
EXTENDS Naturals, FiniteSets
\* Review #2762: added #14 and #16. The review came before this model.
\* Source: safeWriteJson reads a settings path, mode, and merge result.
\* Sink: the temp-file mode and replacement path. File metadata is an oracle.
\* Failure: replacement changes permissions, replaces a symlink, or writes an unchanged file.
\* Invariants: KeepMode, KeepLink, SkipUnchanged.
\* Expect: removing each guard fails its invariant. No independent finding is expected.
\* Scope: a stable file alias, including an absent target. Concurrent link changes are outside scope.
\* Property test: utils/__tests__/safeWriteJson.metadata.test.ts.
\* Prior result: fixed held in 2 states. All three variants fail with their named invariants.
\* Replay: POSIX modes, symlinks, and unchanged merges fail on old code and pass on the fix.
\* Review: added 2, covered 0, gap 1. Concurrent link changes remain outside scope.
\* Cost: one agent, shared with the settings review. No independent defect was found.
\* This model does not prove the code.
\* Supplied code-reading follow-up: add SameFileSerialized. This is not a new review round.
\* Failure: write, delete, and recovery use different locks for one file alias.
\* Source: resolveFileLockPath. Sink: acquireFileLock and the path given to each file operation.
\* Expect: shared resolution serializes all three operations, including when the target is absent.
\* Replay before fix: four leaf-symlink cases fail. Four directory-symlink cases already pass.
\* Property test: utils/__tests__/jsonFileLockIdentity.test.ts. Path resolution is an oracle here.
\* Prior result: fixed held in 8 states. All four variants fail, including different lock identities.
\* Replay after fix: all alias cases pass. Recovery and deletion no longer overlap an active writer.
\* Supplied follow-up: added 1, covered 0, gap 0. This was a code observation, not a new review round.
\* Cost: one agent, shared resolver and alias tests. The supplied observation came before this invariant.
\* Simplification: store active operations and derive lock keys. Preserve the operation outcome through cleanup.
\* Failure: release is omitted or repeated, or its error replaces the operation outcome.
\* Source: withFileLock callback and acquisition result. Sink: release count and returned result.
\* Invariants: ReleasedOnce, PreservedOutcome, ReleaseAfterOperation. Operation and release errors are input oracles.
\* Expect: cleanup outcomes remain unchanged. Missing, duplicate, uncaught, and early release variants fail.
\* Property test: utils/__tests__/fileLock.test.ts. Existing alias tests cover real operations.
\* Sources: proper-lockfile lock API; ECMAScript 2026 section 14.15.3.
\* https://github.com/moxystudio/node-proper-lockfile
\* https://tc39.es/ecma262/2026/multipage/ecmascript-language-statements-and-declarations.html#sec-try-statement-runtime-semantics-evaluation
\* Result: fixed holds in 192 states. All eight failure variants fail as expected.
\* Replay: omitted, duplicate, uncaught, and early release mutations each fail the real-code tests.
\* The original cleanup cases pass before refactoring. No new defect was found.
\* The active-set representation derives lock keys. Cleanup inputs and phases add the extra states.
\* Cost: one agent, one private helper and one cleanup block, no new dependency.
\* The simplification proposal came before these invariants. This model does not prove the code.
CONSTANTS PreserveMode, FollowLink, SkipMerge, CanonicalLocks, CleanupPolicy, KeepOperationOutcome, AwaitOperation
VARIABLES active, phase, modeKept, linkKept, unchangedKept,
    cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned
vars == <<active, phase, modeKept, linkKept, unchangedKept,
    cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
Operations == {"write", "delete", "recover"}
LockKey(op) == IF CanonicalLocks \/ op = "write" THEN "real" ELSE "alias"
Init == active = {} /\ phase = "read" /\ modeKept = TRUE /\ linkKept = TRUE /\ unchangedKept = TRUE
    /\ cleanupPhase = "acquire" /\ operationOutcome \in {"ok", "error"}
    /\ releaseFails \in BOOLEAN /\ acquireFails \in BOOLEAN /\ releaseCount = 0 /\ returned = "none"
Replace ==
    /\ phase = "read" /\ phase' = "done"
    /\ UNCHANGED <<active, cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
    /\ \E restricted \in BOOLEAN, linked \in BOOLEAN, unchanged \in BOOLEAN :
        /\ modeKept' = (~restricted \/ PreserveMode \/ (unchanged /\ SkipMerge))
        /\ linkKept' = (~linked \/ FollowLink \/ (unchanged /\ SkipMerge))
        /\ unchangedKept' = (~unchanged \/ SkipMerge)
Acquire ==
    /\ \E op \in Operations \ active :
        /\ \A peer \in active : LockKey(peer) # LockKey(op)
        /\ active' = active \cup {op}
    /\ UNCHANGED <<phase, modeKept, linkKept, unchangedKept,
        cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
Release ==
    /\ \E op \in active : active' = active \ {op}
    /\ UNCHANGED <<phase, modeKept, linkKept, unchangedKept,
        cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
AcquireForWork ==
    /\ cleanupPhase = "acquire"
    /\ cleanupPhase' = IF acquireFails THEN "done" ELSE "operation"
    /\ returned' = IF acquireFails THEN "acquire-error" ELSE returned
    /\ UNCHANGED <<active, phase, modeKept, linkKept, unchangedKept,
        operationOutcome, releaseFails, acquireFails, releaseCount>>
FinishOperation ==
    /\ cleanupPhase = "operation" /\ cleanupPhase' = "cleanup"
    /\ UNCHANGED <<active, phase, modeKept, linkKept, unchangedKept,
        operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
FinishCleanup ==
    /\ cleanupPhase = "cleanup" /\ cleanupPhase' = "done"
    /\ releaseCount' = CASE CleanupPolicy = "never" -> 0 [] CleanupPolicy = "twice" -> 2 [] OTHER -> 1
    /\ returned' = IF releaseFails /\ ~KeepOperationOutcome THEN "release-error" ELSE operationOutcome
    /\ UNCHANGED <<active, phase, modeKept, linkKept, unchangedKept, operationOutcome, releaseFails, acquireFails>>
ReleaseEarly ==
    /\ cleanupPhase = "operation" /\ ~AwaitOperation /\ releaseCount = 0 /\ releaseCount' = 1
    /\ UNCHANGED <<active, phase, modeKept, linkKept, unchangedKept,
        cleanupPhase, operationOutcome, releaseFails, acquireFails, returned>>
Next == ReleaseEarly \/ Replace \/ Acquire \/ Release \/ AcquireForWork \/ FinishOperation \/ FinishCleanup
Spec == Init /\ [][Next]_vars
SameFileSerialized == Cardinality(active) <= 1
ReleaseAfterOperation == cleanupPhase = "operation" => releaseCount = 0
ReleasedOnce == cleanupPhase = "done" => releaseCount = IF acquireFails THEN 0 ELSE 1
PreservedOutcome == cleanupPhase = "done" => returned = IF acquireFails THEN "acquire-error" ELSE operationOutcome
KeepMode == modeKept
KeepLink == linkKept
SkipUnchanged == unchangedKept
====
