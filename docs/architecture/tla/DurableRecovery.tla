---- MODULE DurableRecovery ----
\* Durable operation and crash recovery model for issue 1690.
\* Gaps: LIFE-GAP-004, 005, 006, 021, 023.
\* Hardened mappings: LIFE-GAP-039, LIFE-GAP-040.
\* Sources: TaskHistoryStore.atomicUpdatePair, delegateParentAndOpenChild,
\* reopenParentFromDelegation, TaskHistoryStore.dispose, TaskHistoryStore.delete,
\* TaskHistoryStore.reconcileDelegationStateCore, cancelTaskInternal,
\* evictCurrentTask via markDelegatedChildInterrupted.
\* Sinks: the two task files, parent messages, task replay on reopen.
\* Failure: a cut between durable steps leaves a split state with false success.
\* Invariant NoSplitSuccess: a success report means both disks hold the target.
\* Invariant NoUnrecoveredResult: a failure report over a visible result
\*   needs a durable pair intent, or the result has no recovery path.
\* Invariant NoPostDisposeWrite: no write commits after disposal settles.
\* Invariant DeleteTruthful: a delete reports success only when the file is
\*   gone from disk and the cache no longer keeps the record.
\* Invariant BoundedReplay: rejected pending replay stops after one attempt.
\* Invariant StartupSettles: each interrupt path settles the rejected action.
\* Model: one parent and one child. Disks hold persisted statuses.
\* Expectation before the run: TLC finds each defect in its sabotage mode.
\* It keeps the fixed modes free of the same witnesses.
\* Cost: base cfg passes with 88 distinct states. Each sabotage cfg fails
\* its named invariant in 2 to 5 states. Gate time is under one minute.
\* Findings: TLC found the split pair, the post-dispose write, the false
\* delete success, the unbounded replay, and the unsettled startup path.
\* Each witness replays on the real code as a failing test.
\* Replay: TaskHistoryStore.durableRecovery.spec.ts. Five tests failed
\* before the fix. One test passed before the fix by construction.
\* After the fix all six tests pass.
\* Ratchet: 0 covered, 0 added, 0 gap. No review round yet.
\* The model checks the safety claims. It does not prove the code correct.
\* Failures are redone and dropped. They are oracles. They do not stop a cut.

EXTENDS Naturals, FiniteSets

CONSTANT Mode

VARIABLES childDisk, parentDisk, resultVisible, pairIntent, storeClosed,
          pending, settled, attempts, reported, deletedReported, cacheKept,
          interruptPath

Statuses == {"active", "delegated", "interrupted", "completed"}
Modes == {"Fixed", "PairUnfixed", "CloseNoDrain", "DeleteSwallow",
          "PendingUnbounded", "StartupDrop"}

TypeOK ==
    /\ childDisk \in Statuses \union {"deleted"}
    /\ parentDisk \in Statuses
    /\ resultVisible \in BOOLEAN
    /\ pairIntent \in BOOLEAN
    /\ storeClosed \in BOOLEAN
    /\ pending \in {"none", "rejected"}
    /\ settled \in BOOLEAN
    /\ attempts \in Nat
    /\ reported \in {"none", "success", "failure"}
    /\ deletedReported \in {"none", "success", "failure"}
    /\ cacheKept \in BOOLEAN
    /\ interruptPath \in {"none", "cancelEvict", "startup"}

Init ==
    /\ childDisk = "active"
    /\ parentDisk = "delegated"
    /\ resultVisible = FALSE
    /\ pairIntent = FALSE
    /\ storeClosed = FALSE
    /\ pending = "rejected"
    /\ settled = FALSE
    /\ attempts = 0
    /\ reported = "none"
    /\ deletedReported = "none"
    /\ cacheKept = TRUE
    /\ interruptPath = "none"

NoSplitSuccess ==
    reported = "success" =>
        /\ childDisk = "completed"
        /\ parentDisk = "active"

NoUnrecoveredResult ==
    (reported = "failure" /\ resultVisible) =>
        (parentDisk = "active" \/ pairIntent)

NoPostDisposeWrite ==
    (storeClosed /\ reported = "none" /\ deletedReported = "none") =>
        /\ childDisk = "active"
        /\ parentDisk = "delegated"
        /\ resultVisible = FALSE
        /\ pairIntent = FALSE

DeleteTruthfulInv ==
    deletedReported = "success" =>
        /\ cacheKept = FALSE
        /\ childDisk = "deleted"

BoundedReplay ==
    attempts <= 1

StartupSettles ==
    interruptPath \in {"cancelEvict", "startup"} => settled

\* Completion messages land before the pair commit.
WriteResult ==
    /\ Mode \in {"Fixed", "PairUnfixed"}
    /\ storeClosed = FALSE
    /\ reported = "none"
    /\ resultVisible = FALSE
    /\ resultVisible' = TRUE
    /\ UNCHANGED <<childDisk, parentDisk, pairIntent, storeClosed, pending,
                   settled, attempts, reported, deletedReported, cacheKept,
                   interruptPath>>

\* Unfixed pair: the first disk write lands, then the step stops.
\* No intent is armed. The error reports failure over a split state.
PairCut ==
    /\ Mode = "PairUnfixed"
    /\ storeClosed = FALSE
    /\ reported = "none"
    /\ childDisk = "active"
    /\ parentDisk = "delegated"
    /\ childDisk' = "completed"
    /\ reported' = "failure"
    /\ UNCHANGED <<parentDisk, resultVisible, pairIntent, storeClosed,
                   pending, settled, attempts, deletedReported, cacheKept,
                   interruptPath>>

\* The unfixed pair can still land the second write later.
PairSecondWrite ==
    /\ Mode = "PairUnfixed"
    /\ storeClosed = FALSE
    /\ childDisk = "completed"
    /\ parentDisk = "delegated"
    /\ parentDisk' = "active"
    /\ UNCHANGED <<childDisk, resultVisible, pairIntent, storeClosed,
                   pending, settled, attempts, reported, deletedReported,
                   cacheKept, interruptPath>>

\* Intent pair: the intent is durable before either disk write.
PairIntentCommit ==
    /\ Mode = "Fixed"
    /\ deletedReported = "none"
    /\ storeClosed = FALSE
    /\ reported = "none"
    /\ childDisk = "active"
    /\ parentDisk = "delegated"
    /\ pairIntent' = TRUE
    /\ childDisk' = "completed"
    /\ parentDisk' = "active"
    /\ reported' = "success"
    /\ UNCHANGED <<resultVisible, storeClosed, pending, settled, attempts,
                   deletedReported, cacheKept, interruptPath>>

\* Intent pair, first write fails: the intent stays for recovery replay.
PairIntentFail ==
    /\ Mode = "Fixed"
    /\ deletedReported = "none"
    /\ storeClosed = FALSE
    /\ reported = "none"
    /\ childDisk = "active"
    /\ parentDisk = "delegated"
    /\ pairIntent' = TRUE
    /\ reported' = "failure"
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, storeClosed,
                   pending, settled, attempts, deletedReported, cacheKept,
                   interruptPath>>

\* Dispose with drain: disposal settles before any queued write lands.
DisposeDrain ==
    /\ Mode = "Fixed"
    /\ reported = "none"
    /\ deletedReported = "none"
    /\ storeClosed = FALSE
    /\ resultVisible = FALSE
    /\ storeClosed' = TRUE
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent, pending,
                   settled, attempts, reported, deletedReported, cacheKept,
                   interruptPath>>

\* Dispose without drain: the queued write lands after disposal settles.
DisposeNoDrain ==
    /\ Mode = "CloseNoDrain"
    /\ storeClosed = FALSE
    /\ storeClosed' = TRUE
    /\ childDisk' = "completed"
    /\ resultVisible' = TRUE
    /\ UNCHANGED <<parentDisk, pairIntent, pending, settled, attempts,
                   reported, deletedReported, cacheKept, interruptPath>>

\* Truthful delete: an unlink failure keeps the cache and reports failure.
DeleteTruthFail ==
    /\ Mode = "Fixed"
    /\ reported = "none"
    /\ storeClosed = FALSE
    /\ deletedReported = "none"
    /\ deletedReported' = "failure"
    /\ cacheKept' = TRUE
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, pending, settled, attempts, reported,
                   interruptPath>>

DeleteTruthOk ==
    /\ Mode = "Fixed"
    /\ reported = "none"
    /\ childDisk = "active"
    /\ storeClosed = FALSE
    /\ deletedReported = "none"
    /\ deletedReported' = "success"
    /\ cacheKept' = FALSE
    /\ childDisk' = "deleted"
    /\ UNCHANGED <<parentDisk, resultVisible, pairIntent, storeClosed,
                   pending, settled, attempts, reported, interruptPath>>

\* Swallowing delete: the cache goes, success reports, the file stays.
DeleteSwallowFail ==
    /\ Mode = "DeleteSwallow"
    /\ storeClosed = FALSE
    /\ deletedReported = "none"
    /\ deletedReported' = "success"
    /\ cacheKept' = FALSE
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, pending, settled, attempts, reported,
                   interruptPath>>

SettlePending ==
    /\ Mode \in {"Fixed", "PendingUnbounded"}
    /\ storeClosed = FALSE
    /\ pending = "rejected"
    /\ settled' = TRUE
    /\ pending' = "none"
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, attempts, reported, deletedReported,
                   cacheKept, interruptPath>>

\* Bounded mode persists one attempt counter before any replay.
BoundRejected ==
    /\ Mode = "Fixed"
    /\ storeClosed = FALSE
    /\ pending = "rejected"
    /\ attempts = 0
    /\ attempts' = 1
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, pending, settled, reported,
                   deletedReported, cacheKept, interruptPath>>

\* Unbounded mode replays the rejected action with no counter bound.
ReplayRejected ==
    /\ Mode = "PendingUnbounded"
    /\ storeClosed = FALSE
    /\ pending = "rejected"
    /\ attempts' = attempts + 1
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, pending, settled, reported,
                   deletedReported, cacheKept, interruptPath>>

\* Startup repair settles the rejected action like the live paths do.
StartupSettlePath ==
    /\ Mode = "Fixed"
    /\ storeClosed = FALSE
    /\ interruptPath = "none"
    /\ interruptPath' = "startup"
    /\ settled' = TRUE
    /\ pending' = "none"
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, attempts, reported, deletedReported,
                   cacheKept>>

\* Startup repair drops the action without settlement. This must fail.
StartupDropPath ==
    /\ Mode = "StartupDrop"
    /\ storeClosed = FALSE
    /\ interruptPath = "none"
    /\ interruptPath' = "startup"
    /\ pending' = "none"
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, settled, attempts, reported,
                   deletedReported, cacheKept>>

CancelEvictPath ==
    /\ Mode \in {"Fixed", "StartupDrop"}
    /\ storeClosed = FALSE
    /\ interruptPath = "none"
    /\ interruptPath' = "cancelEvict"
    /\ settled' = TRUE
    /\ pending' = "none"
    /\ UNCHANGED <<childDisk, parentDisk, resultVisible, pairIntent,
                   storeClosed, attempts, reported, deletedReported,
                   cacheKept>>

Next ==
    \/ WriteResult
    \/ PairCut
    \/ PairSecondWrite
    \/ PairIntentCommit
    \/ PairIntentFail
    \/ DisposeDrain
    \/ DisposeNoDrain
    \/ DeleteTruthFail
    \/ DeleteTruthOk
    \/ DeleteSwallowFail
    \/ SettlePending
    \/ BoundRejected
    \/ ReplayRejected
    \/ StartupSettlePath
    \/ StartupDropPath
    \/ CancelEvictPath

Spec == Init /\ [][Next]_<<childDisk, parentDisk, resultVisible, pairIntent,
                            storeClosed, pending, settled, attempts,
                            reported, deletedReported, cacheKept,
                            interruptPath>>

====
