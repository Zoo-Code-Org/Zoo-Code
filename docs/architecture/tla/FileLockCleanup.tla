---- MODULE FileLockCleanup ----
\* Source: withFileLock acquisition and callback. Sink: release count and returned outcome.
\* Failure: release is early, omitted, repeated, or hides the operation outcome.
\* Property test: utils/__tests__/fileLock.test.ts. Errors are input oracles.
\* Replay: all four cleanup mutations fail real-code tests. Original cleanup cases pass.
\* Review ratchet: added 0, covered 0, gap 0. This is a simplification contract.
\* Expect: fixed checks pass and each retained guard-removal check fails.
\* Cost: one agent; split from independent projections of the 192-state model.
\* Result: fixed passes in 24 states; all 4 failure variants fail. No new defect found.
\* Prior review or proposal came before these invariants.
\* This model does not prove the code. No new production change is included.
EXTENDS Naturals, FiniteSets
CONSTANTS CleanupPolicy, KeepOperationOutcome, AwaitOperation
VARIABLES cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned
vars == <<cleanupPhase, operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
Init == cleanupPhase = "acquire" /\ operationOutcome \in {"ok", "error"}
    /\ releaseFails \in BOOLEAN /\ acquireFails \in BOOLEAN /\ releaseCount = 0 /\ returned = "none"
AcquireForWork ==
    /\ cleanupPhase = "acquire"
    /\ cleanupPhase' = IF acquireFails THEN "done" ELSE "operation"
    /\ returned' = IF acquireFails THEN "acquire-error" ELSE returned
    /\ UNCHANGED <<operationOutcome, releaseFails, acquireFails, releaseCount>>
FinishOperation ==
    /\ cleanupPhase = "operation" /\ cleanupPhase' = "cleanup"
    /\ UNCHANGED <<operationOutcome, releaseFails, acquireFails, releaseCount, returned>>
FinishCleanup ==
    /\ cleanupPhase = "cleanup" /\ cleanupPhase' = "done"
    /\ releaseCount' = CASE CleanupPolicy = "never" -> 0 [] CleanupPolicy = "twice" -> 2 [] OTHER -> 1
    /\ returned' = IF releaseFails /\ ~KeepOperationOutcome THEN "release-error" ELSE operationOutcome
    /\ UNCHANGED <<operationOutcome, releaseFails, acquireFails>>
ReleaseEarly ==
    /\ cleanupPhase = "operation" /\ ~AwaitOperation /\ releaseCount = 0 /\ releaseCount' = 1
    /\ UNCHANGED <<cleanupPhase, operationOutcome, releaseFails, acquireFails, returned>>
Next == AcquireForWork \/ FinishOperation \/ FinishCleanup \/ ReleaseEarly
Spec == Init /\ [][Next]_vars
ReleaseAfterOperation == cleanupPhase = "operation" => releaseCount = 0
ReleasedOnce == cleanupPhase = "done" => releaseCount = IF acquireFails THEN 0 ELSE 1
PreservedOutcome == cleanupPhase = "done" => returned = IF acquireFails THEN "acquire-error" ELSE operationOutcome
====
