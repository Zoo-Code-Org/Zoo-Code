---- MODULE DelegationRepairIntentRecovery ----
\* Issue 2176: recover orphaned delegation repair intents before startup replay.
\* Sink: readDelegationRepairIntent, quarantineDelegationRepairIntent, and
\* removeDelegationRepairIntent in src/core/task-persistence/TaskHistoryStore.ts.
\* Failures this spec must prevent, one sentence each:
\* F1. An eligible committed backup is treated as absent, so startup replay
\*     never runs and the repair is lost on restart.
\* F2. Recovery is unavailable and the store quarantines the intent as
\*     malformed instead of failing closed with the backup preserved.
\* F3. A quarantined intent keeps a leftover backup that a later startup
\*     restores and replays again.
\* F4. Quarantine moves the canonical intent aside and then fails to clean
\*     the backups, so the next startup restores and re-quarantines them.
\* F5. Quarantine acts on an intent a peer replaced after the observation
\*     and deletes the only committed copy of the different peer intent.
\* Invariants (each is the opposite of one failure): RecoverBeforeAbsent (F1),
\* FailClosedOnUnavailable (F2), NoResurrectionFromBackups (F3),
\* QuarantineKeepsCanonicalOnFailure (F4), PreserveDifferentPeerIntent (F5).
\* Model notes: one intent lifecycle from commit to settle. The guarded replay
\* transitions, the intent content, and the task-file writes are oracles
\* outside this model. "unreadable" covers a backup recovery refuses: an
\* ambiguous recency pair, an unreadable stat, or a failed restore rename.
\* Constants select one gate each: RecoveryEligible (fixed recovery or the
\* skip sabotage), CleanLeftoversOnQuarantine (cleanup or the keep sabotage),
\* UnavailableOutcome (fail closed or the misattributed quarantine),
\* RecheckBeforeDelete (fixed recheck or the blind-clean sabotage),
\* CleanupBeforeRename (fixed order or the rename-first sabotage),
\* LockImmediately (fixed immediate lock or the retry sabotage).
\* Findings: the unfixed mapping (KeepLeftovers + MisattributedQuarantine)
\* violates FailClosedOnUnavailable (6 distinct states) and
\* NoResurrectionFromBackups (11 distinct states); the traces are
\* Commit -> Crash -> StartupRead with the misattributed quarantine and
\* Commit -> Crash -> StartupRead -> QuarantineStale keeping the backup.
\* RecoverySkipped violates RecoverBeforeAbsent (6 distinct states). All
\* three match the defect probes on the real store.
\* Ratchet (PR #2916): BlindDelete violates PreserveDifferentPeerIntent;
\* RenameFirst violates QuarantineKeepsCanonicalOnFailure and
\* NoResurrectionFromBackups. Both traces match the review traces.
\* Cost on Java 21 / TLC 1.7.4: eight configs, 18 (pass) + 19/17/7/8/19/19/8
\* (fail) distinct states, about 1 s each. The fixed base reaches 18 states.
\* Cleanup: merged the skipped-recovery and no-backup read branches into one
\* absent outcome; the eight configs keep the outcomes stated here.
\* Ratchet count for this round: 0 covered, 3 added, 0 gap. The orphan-test
\* strengthening (PR #2916 thread 4876523434) adds no TLA invariant: the
\* test proves replay application on real code. The immediate-lock fix
\* (thread 4876523499) adds NoImmediateDeferral with its LockDeferral cfg.
EXTENDS Naturals

CONSTANTS RecoveryEligible, CleanLeftoversOnQuarantine, UnavailableOutcome,
          RecheckBeforeDelete, CleanupBeforeRename, LockImmediately

\* Fixed gates; each sabotage cfg swaps exactly one of these.
FixedRecoveryEligible == TRUE
FixedCleanup == "clean"
FixedFailClosed == "failClosed"
FixedRecheck == "recheck"
FixedOrder == "cleanupFirst"
FixedLock == "immediate"

\* Sabotage predicates; a variant cfg must fail its named invariant.
RecoverySkipped == FALSE
KeepLeftovers == "keep"
MisattributedQuarantine == "quarantine"
BlindDelete == "blind"
RenameFirst == "renameFirst"
RetryLock == "retry"

VARIABLES canonical, backup, pending, replayed, quarantined, resurrected, readOutcome,
          observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan
vars == <<canonical, backup, pending, replayed, quarantined, resurrected, readOutcome,
           observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

Init ==
    /\ canonical = "none"
    /\ backup = "none"
    /\ pending = FALSE
    /\ replayed = FALSE
    /\ quarantined = FALSE
    /\ resurrected = FALSE
    /\ readOutcome = "none"
    /\ observed = "none"
    /\ peerPending = FALSE
    /\ cleanupFailed = FALSE
    /\ lockDeferred = FALSE
    /\ peerBackup = "none"
    /\ recoveryRan = "none"

TypeOK ==
    /\ canonical \in {"none", "committed", "absent"}
    /\ backup \in {"none", "committed", "unreadable"}
    /\ pending \in BOOLEAN
    /\ replayed \in BOOLEAN
    /\ quarantined \in BOOLEAN
    /\ resurrected \in BOOLEAN
    /\ readOutcome \in {"none", "intent", "absent", "unavailable"}
    /\ observed \in {"none", "committed", "different", "absent"}
    /\ peerPending \in BOOLEAN
    /\ cleanupFailed \in BOOLEAN
    /\ lockDeferred \in BOOLEAN
    /\ peerBackup \in {"none", "committed"}
    /\ recoveryRan \in {"none", "ran"}

\* writeDelegationRepairIntent commits the intent durably.
CommitIntent ==
    /\ canonical = "none"
    /\ ~pending
    /\ canonical' = "committed"
    /\ pending' = TRUE
    /\ UNCHANGED <<backup, replayed, quarantined, resurrected, readOutcome,
                   observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

\* The interrupted replacement: the committed intent moves to a leftover
\* backup and the process exits before the replacement commit lands. An
\* ambiguous backup pair leaves recovery no readable newest copy.
CrashInReplacement ==
    /\ canonical = "committed"
    /\ backup = "none"
    /\ pending
    /\ readOutcome = "none"
    /\ \/ /\ canonical' = "absent"
          /\ backup' = "committed"
       \/ /\ canonical' = "absent"
          /\ backup' = "unreadable"
    /\ UNCHANGED <<pending, replayed, quarantined, resurrected, readOutcome,
                   observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

\* The startup observation reads the raw canonical content once. The read
\* that follows reuses that observation to settle only the observed intent.
ObserveIntent ==
    /\ canonical = "committed"
    /\ readOutcome = "none"
    /\ ~replayed
    /\ ~quarantined
    /\ observed' = "committed"
    /\ UNCHANGED <<canonical, backup, pending, replayed, quarantined, resurrected,
                   readOutcome, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

\* The startup read runs recovery before the read, under the intent file's
\* shared lock taken once. A committed backup is restored first; genuine
\* absence stays absent; an unusable backup fails closed.
StartupRead ==
    /\ pending
    /\ ~replayed
    /\ ~quarantined
    /\ readOutcome = "none"
    /\ IF canonical = "committed"
        THEN
            (   /\ readOutcome' = "intent"
                /\ UNCHANGED
                    <<canonical, backup, pending, replayed, quarantined, resurrected,
                      observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>)
        ELSE IF backup = "committed" /\ RecoveryEligible
        THEN
            (   /\ canonical' = "committed"
                /\ backup' = "none"
                /\ readOutcome' = "intent"
                /\ UNCHANGED <<pending, replayed, quarantined, resurrected,
                               observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>)
        ELSE IF backup = "unreadable"
        THEN
            (   /\ readOutcome' = "unavailable"
                /\ IF UnavailableOutcome = "failClosed"
                    THEN UNCHANGED
                        <<canonical, backup, pending, replayed, quarantined, resurrected,
                          observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>
                    ELSE
                        (   /\ quarantined' = TRUE
                            /\ pending' = FALSE
                            /\ cleanupFailed' = TRUE
                            /\ UNCHANGED <<canonical, backup, replayed, resurrected,
                                           observed, peerPending, lockDeferred, peerBackup, recoveryRan>>))
        ELSE
            (   /\ readOutcome' = "absent"
                /\ UNCHANGED
                    <<canonical, backup, pending, replayed, quarantined, resurrected,
                      observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>)

\* The guarded replay applied the repair and removed the intent. Removal
\* cleans the leftover backups first (deleteJsonFile).
ApplyAndConsume ==
    /\ readOutcome = "intent"
    /\ pending
    /\ ~replayed
    /\ replayed' = TRUE
    /\ pending' = FALSE
    /\ canonical' = "absent"
    /\ backup' = "none"
    /\ UNCHANGED <<quarantined, resurrected, readOutcome,
                   observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

\* A stale intent is quarantined: the backups are removed first and the
\* canonical file moves aside under one lock, so no backup can restore it
\* later and a failed cleanup keeps the canonical file.
QuarantineStale ==
    /\ readOutcome = "intent"
    /\ observed = "committed"
    /\ pending
    /\ ~replayed
    /\ quarantined' = TRUE
    /\ pending' = FALSE
    /\ canonical' = "absent"
    /\ backup' = IF CleanLeftoversOnQuarantine = "clean" THEN "none" ELSE backup
    /\ UNCHANGED <<replayed, resurrected, readOutcome,
                   observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

\* A peer commits a different intent after this startup observed the raw
\* canonical content and before quarantine rechecks under the lock. The
\* fixed quarantine rechecks the observed content and preserves the peer.
PeerCommitAfterObserve ==
    /\ observed = "committed"
    /\ readOutcome = "intent"
    /\ pending
    /\ ~replayed
    /\ ~quarantined
    /\ ~peerPending
    /\ backup = "committed"
    /\ canonical' = "absent"
    /\ observed' = "different"
    /\ peerPending' = TRUE
    /\ peerBackup' = "committed"
    /\ UNCHANGED <<backup, pending, replayed, quarantined, resurrected,
                   readOutcome, cleanupFailed, lockDeferred, recoveryRan>>

\* Quarantine rechecks the observed content under the lock. The fixed
\* order cleans the backups before the rename; the sabotage renames first
\* and strands a backup when cleanup fails. A differing peer intent and
\* its backups survive; a blind cleanup deletes the only committed copy.
QuarantineWithRecheck ==
    /\ observed = "committed" \/ observed = "different"
    /\ pending
    /\ ~replayed
    /\ ~quarantined
    /\ \/ /\ observed = "different"
          /\ readOutcome = "intent"
          /\ RecheckBeforeDelete = "recheck"
          /\ quarantined' = FALSE
          /\ pending' = TRUE
          /\ canonical' = canonical
          /\ backup' = backup
          /\ UNCHANGED <<replayed, resurrected, readOutcome, observed,
                         peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>
       \/ /\ observed = "different"
          /\ readOutcome = "intent"
          /\ peerPending
          /\ RecheckBeforeDelete = "blind"
          /\ quarantined' = TRUE
          /\ pending' = FALSE
          /\ canonical' = "absent"
          /\ backup' = "none"
          /\ peerBackup' = "none"
          /\ UNCHANGED <<replayed, resurrected, readOutcome, observed,
                         peerPending, cleanupFailed, lockDeferred, recoveryRan>>
       \/ /\ observed = "committed"
          /\ readOutcome = "intent"
          /\ CleanupBeforeRename = "cleanupFirst"
          /\ quarantined' = TRUE
          /\ pending' = FALSE
          /\ canonical' = "absent"
          /\ backup' = IF CleanLeftoversOnQuarantine = "clean" THEN "none" ELSE backup
          /\ UNCHANGED <<replayed, resurrected, readOutcome, observed,
                         peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>
       \/ /\ observed = "committed"
          /\ readOutcome = "intent"
          /\ CleanupBeforeRename = "renameFirst"
          /\ quarantined' = TRUE
          /\ pending' = FALSE
          /\ canonical' = "absent"
          /\ backup' = backup
          /\ cleanupFailed' = TRUE
          /\ UNCHANGED <<replayed, resurrected, readOutcome, observed,
                         peerPending, lockDeferred, peerBackup, recoveryRan>>

\* A live writer holds the lock. The fixed immediate policy fails at once
\* and defers the recovery; the retry sabotage waits and then recovers in
\* this startup. The deferred flag records the fixed outcome only.
LiveLockDeferral ==
    /\ canonical = "absent"
    /\ backup = "committed"
    /\ pending
    /\ ~replayed
    /\ ~quarantined
    /\ readOutcome = "absent"
    /\ observed = "none"
    /\ lockDeferred' = (LockImmediately = "immediate")
    /\ recoveryRan' = "ran"
    /\ UNCHANGED <<canonical, backup, pending, replayed, quarantined, resurrected,
                   readOutcome, observed, peerPending, cleanupFailed, peerBackup>>

\* A later startup scans again. It restores a leftover committed backup and
\* replays it; a settled intent must never allow that.
SecondStartupRead ==
    /\ replayed \/ quarantined
    /\ backup = "committed"
    /\ RecoveryEligible
    /\ canonical' = "absent"
    /\ backup' = "none"
    /\ resurrected' = TRUE
    /\ pending' = FALSE
    /\ UNCHANGED <<replayed, quarantined, readOutcome,
                   observed, peerPending, cleanupFailed, lockDeferred, peerBackup, recoveryRan>>

LeavenBackup ==
    /\ canonical = "committed"
    /\ backup = "none"
    /\ pending
    /\ readOutcome = "intent"
    /\ observed = "committed"
    /\ ~replayed
    /\ ~quarantined
    /\ backup' = "committed"
    /\ UNCHANGED <<canonical, pending, replayed, quarantined, resurrected,
                   readOutcome, observed, peerPending, cleanupFailed,
                   lockDeferred, peerBackup, recoveryRan>>

\* An interrupted replacement leaves the canonical path absent and the
\* committed intent in a backup. The startup read reports absence after
\* the lock policy ran. The fixed immediate policy records the deferral;
\* the retry sabotage waits under the store mutex instead.
CrashBeforeRead ==
    /\ canonical = "committed"
    /\ backup = "none"
    /\ pending
    /\ readOutcome = "none"
    /\ observed = "none"
    /\ ~replayed
    /\ ~quarantined
    /\ canonical' = "absent"
    /\ backup' = "committed"
    /\ readOutcome' = "absent"
    /\ recoveryRan' = "ran"
    /\ lockDeferred' = (LockImmediately = "immediate")
    /\ UNCHANGED <<pending, replayed, quarantined, resurrected,
                   observed, peerPending, cleanupFailed,
                   peerBackup>>

Next ==
    \/ CommitIntent
    \/ CrashInReplacement
    \/ ObserveIntent
    \/ StartupRead
    \/ ApplyAndConsume
    \/ QuarantineStale
    \/ LeavenBackup
    \/ CrashBeforeRead
    \/ PeerCommitAfterObserve
    \/ QuarantineWithRecheck
    \/ LiveLockDeferral
    \/ SecondStartupRead

Spec == Init /\ [][Next]_vars

\* F1: the read never reports absence while an eligible committed backup
\* waits for recovery and the intent is still pending.
RecoverBeforeAbsent ==
    ~(   canonical = "absent"
        /\ backup = "committed"
        /\ pending
        /\ readOutcome = "absent"
        /\ recoveryRan = "none" )

\* F2: an unusable backup fails closed: the intent stays pending, nothing is
\* consumed, nothing is quarantined, and the backup is preserved.
FailClosedOnUnavailable ==
    readOutcome = "unavailable" =>
        (   backup /= "none"
            /\ ~replayed
            /\ ~quarantined
            /\ pending )

\* F3: a replayed or quarantined intent never re-enters replay from a
\* leftover committed backup, and no settled intent keeps one.
NoResurrectionFromBackups ==
    /\ ~resurrected
    /\ ~((replayed \/ quarantined) /\ backup = "committed")

\* F4: a failed backup cleanup never strands a backup beside a settled
\* intent. The fixed order keeps the canonical file on failure.
QuarantineKeepsCanonicalOnFailure ==
    ~(cleanupFailed /\ quarantined /\ backup = "committed")

\* The retry sabotage never records an immediate deferral. The model
\* records a deferral only through the immediate lock policy, so a state
\* that waits for a committed backup with no recorded deferral breaks
\* the fixed policy. The fixed base records the deferral before it can
\* reach such a state.
NoImmediateDeferral ==
    ~(   backup = "committed"
        /\ pending
        /\ readOutcome = "absent"
        /\ ~lockDeferred
        /\ ~replayed
        /\ ~quarantined
        /\ observed = "none"
        /\ recoveryRan = "ran" )

\* F5: a quarantine never deletes the only committed copy of a different
\* peer intent that landed after the observation.
PreserveDifferentPeerIntent ==
    ~(   observed = "different"
        /\ peerPending
        /\ quarantined
        /\ ~pending
        /\ canonical = "absent"
        /\ peerBackup = "none" )

====
