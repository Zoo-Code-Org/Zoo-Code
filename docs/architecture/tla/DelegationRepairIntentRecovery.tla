---- MODULE DelegationRepairIntentRecovery ----
\* Issue 2176: recover orphaned delegation repair intents before startup replay.
\* Source: an interrupted two-step intent replacement in safeWriteJson (the
\* Windows EPERM fallback or a failed rollback) leaves the committed intent in
\* a leftover backup while the canonical intent path is absent.
\* Sink: readDelegationRepairIntent, quarantineDelegationRepairIntent, and
\* removeDelegationRepairIntent in src/core/task-persistence/TaskHistoryStore.ts.
\* Failures this spec must prevent, one sentence each:
\* F1. An eligible committed backup is treated as absent, so startup replay
\*     never runs and the repair is lost on restart.
\* F2. Recovery is unavailable and the store quarantines the intent as
\*     malformed instead of failing closed with the backup preserved.
\* F3. A quarantined intent keeps a leftover backup that a later startup
\*     restores and replays again.
\* Invariants (each is the opposite of one failure): RecoverBeforeAbsent (F1),
\* FailClosedOnUnavailable (F2), NoResurrectionFromBackups (F3).
\* Model notes: one intent lifecycle from commit to settle. The guarded replay
\* transitions, the intent content, and the task-file writes are oracles
\* outside this model. "unreadable" covers a backup recovery refuses: an
\* ambiguous recency pair, an unreadable stat, or a failed restore rename.
\* Constants select one gate each: RecoveryEligible (fixed recovery or the
\* skip sabotage), CleanLeftoversOnQuarantine (cleanup or the keep sabotage),
\* UnavailableOutcome (fail closed or the misattributed quarantine).
\* Findings: the unfixed mapping (KeepLeftovers + MisattributedQuarantine)
\* violates FailClosedOnUnavailable (6 distinct states) and
\* NoResurrectionFromBackups (11 distinct states); the traces are
\* Commit -> Crash -> StartupRead with the misattributed quarantine and
\* Commit -> Crash -> StartupRead -> QuarantineStale keeping the backup.
\* RecoverySkipped violates RecoverBeforeAbsent (6 distinct states). All
\* three match the defect probes on the real store.
\* Cost on Java 21 / TLC 1.7.4: four configs, 10 (pass) + 11/6/6 (fail)
\* distinct states, about 1 s each. The fixed base reaches 10 states.
\* Cleanup: merged the skipped-recovery and no-backup read branches into one
\* absent outcome; all four configs keep their outcomes and state counts.
\* Ratchet: 0 covered, 0 added, 0 gap.
EXTENDS Naturals

CONSTANTS RecoveryEligible, CleanLeftoversOnQuarantine, UnavailableOutcome

\* Fixed gates; each sabotage cfg swaps exactly one of these.
FixedRecoveryEligible == TRUE
FixedCleanup == "clean"
FixedFailClosed == "failClosed"

\* Sabotage predicates; a variant cfg must fail its named invariant.
RecoverySkipped == FALSE
KeepLeftovers == "keep"
MisattributedQuarantine == "quarantine"

VARIABLES canonical, backup, pending, replayed, quarantined, resurrected, readOutcome
vars == <<canonical, backup, pending, replayed, quarantined, resurrected, readOutcome>>

Init ==
    /\ canonical = "none"
    /\ backup = "none"
    /\ pending = FALSE
    /\ replayed = FALSE
    /\ quarantined = FALSE
    /\ resurrected = FALSE
    /\ readOutcome = "none"

TypeOK ==
    /\ canonical \in {"none", "committed", "absent"}
    /\ backup \in {"none", "committed", "unreadable"}
    /\ pending \in BOOLEAN
    /\ replayed \in BOOLEAN
    /\ quarantined \in BOOLEAN
    /\ resurrected \in BOOLEAN
    /\ readOutcome \in {"none", "intent", "absent", "unavailable"}

\* writeDelegationRepairIntent commits the intent durably.
CommitIntent ==
    /\ canonical = "none"
    /\ ~pending
    /\ canonical' = "committed"
    /\ pending' = TRUE
    /\ UNCHANGED <<backup, replayed, quarantined, resurrected, readOutcome>>

\* The interrupted replacement: the committed intent moves to a leftover
\* backup and the process exits before the replacement commit lands. An
\* ambiguous backup pair leaves recovery no readable newest copy.
CrashInReplacement ==
    /\ canonical = "committed"
    /\ backup = "none"
    /\ pending
    /\ \/ /\ canonical' = "absent"
          /\ backup' = "committed"
       \/ /\ canonical' = "absent"
          /\ backup' = "unreadable"
    /\ UNCHANGED <<pending, replayed, quarantined, resurrected, readOutcome>>

\* The startup read runs recovery before the read, under the intent file's
\* shared lock taken once. A committed backup is restored first; genuine
\* absence stays absent; an unusable backup fails closed.
StartupRead ==
    /\ pending
    /\ ~replayed
    /\ ~quarantined
    /\ IF canonical = "committed"
        THEN
            (   /\ readOutcome' = "intent"
                /\ UNCHANGED
                    <<canonical, backup, pending, replayed, quarantined, resurrected>>)
        ELSE IF backup = "committed" /\ RecoveryEligible
        THEN
            (   /\ canonical' = "committed"
                /\ backup' = "none"
                /\ readOutcome' = "intent"
                /\ UNCHANGED <<pending, replayed, quarantined, resurrected>>)
        ELSE IF backup = "unreadable"
        THEN
            (   /\ readOutcome' = "unavailable"
                /\ IF UnavailableOutcome = "failClosed"
                    THEN UNCHANGED
                        <<canonical, backup, pending, replayed, quarantined, resurrected>>
                    ELSE
                        (   /\ quarantined' = TRUE
                            /\ pending' = FALSE
                            /\ UNCHANGED <<canonical, backup, replayed, resurrected>>))
        ELSE
            (   /\ readOutcome' = "absent"
                /\ UNCHANGED
                    <<canonical, backup, pending, replayed, quarantined, resurrected>>)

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
    /\ UNCHANGED <<quarantined, resurrected, readOutcome>>

\* A stale intent is quarantined: the canonical file moves aside and the
\* leftover backups are removed, so no backup can restore it later.
QuarantineStale ==
    /\ readOutcome = "intent"
    /\ pending
    /\ ~replayed
    /\ quarantined' = TRUE
    /\ pending' = FALSE
    /\ canonical' = "absent"
    /\ backup' = IF CleanLeftoversOnQuarantine = "clean" THEN "none" ELSE backup
    /\ UNCHANGED <<replayed, resurrected, readOutcome>>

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
    /\ UNCHANGED <<replayed, quarantined, readOutcome>>

Next ==
    \/ CommitIntent
    \/ CrashInReplacement
    \/ StartupRead
    \/ ApplyAndConsume
    \/ QuarantineStale
    \/ SecondStartupRead

Spec == Init /\ [][Next]_vars

\* F1: the read never reports absence while an eligible committed backup
\* waits for recovery and the intent is still pending.
RecoverBeforeAbsent ==
    ~(   canonical = "absent"
        /\ backup = "committed"
        /\ pending
        /\ readOutcome = "absent" )

\* F2: an unusable backup fails closed: the intent stays pending, nothing is
\* consumed, nothing is quarantined, and the backup is preserved.
FailClosedOnUnavailable ==
    readOutcome = "unavailable" =>
        (   backup /= "none"
            /\ pending
            /\ ~replayed
            /\ ~quarantined )

\* F3: a replayed or quarantined intent never re-enters replay from a
\* leftover committed backup, and no settled intent keeps one.
NoResurrectionFromBackups ==
    /\ ~resurrected
    /\ ~((replayed \/ quarantined) /\ backup = "committed")

====
