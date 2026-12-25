-------------------------- MODULE ProviderReset --------------------------
EXTENDS TLC
(***************************************************************************
Source: ContextProxy.resetAllState and ClineProvider.resetState.
Sink: empty active record, supporting cleanup and automatic profile restoration.
Expected: expose early cleanup and restore from profiles left by failed cleanup.
Failure: cleanup removes the only source before the tombstone commits.
Failure: automatic mode or history activation revives an acknowledged empty reset.
Failure: a context cleanup error skips the named-profile cleanup attempt.
Store and cleanup outcomes are oracles. Explicit user selections are outside this run.
TLC: 20 states; auto-restore, early-cleanup, skip-named and stale-eligibility faults fail at 17, 6, 7 and 21 states. Review #3096 adds caller cleanup and restore checks.
The model does not cover MiMo migration interleavings or physical orphan erasure.
Cost: extended the reset model and replayed cleanup failures in caller tests.
Review ratchet #3096: covered 1, added 3, gap 1 (unknown orphan erasure).
The candidate-read action checks eligibility again after reset acquires the fence.
An explicitly selected empty named profile is not an empty reset record.
Production tests cover that input distinction; parsing remains an oracle.
***************************************************************************)
CONSTANT Fault
VARIABLES phase, empty, recovery, named, acknowledged, namedAttempted, candidateEligible
vars == <<phase, empty, recovery, named, acknowledged, namedAttempted, candidateEligible>>
Init == /\ phase = "ready" /\ empty = FALSE /\ recovery = TRUE
        /\ named = TRUE /\ acknowledged = FALSE /\ namedAttempted = FALSE /\ candidateEligible = FALSE
Reserve == /\ phase = "ready" /\ phase' = "reserved"
           /\ UNCHANGED <<empty, recovery, named, acknowledged, namedAttempted, candidateEligible>>
Commit == /\ phase = "reserved" /\ phase' = "committed" /\ empty' = TRUE /\ acknowledged' = TRUE
          /\ UNCHANGED <<recovery, named, namedAttempted, candidateEligible>>
Cleanup == /\ phase = "committed" /\ recovery' \in {recovery, FALSE}
           /\ phase' = IF Fault = "skipNamed" THEN "done" ELSE "named"
           /\ UNCHANGED <<empty, named, acknowledged, namedAttempted, candidateEligible>>
NamedCleanup == /\ phase = "named" /\ named' \in {named, FALSE}
                /\ namedAttempted' = TRUE /\ phase' = "done"
                /\ UNCHANGED <<empty, recovery, acknowledged, candidateEligible>>
Fail == /\ phase = "reserved" /\ phase' = "done"
        /\ UNCHANGED <<empty, recovery, named, acknowledged, namedAttempted, candidateEligible>>
EarlyCleanup == /\ Fault = "early" /\ phase = "reserved" /\ recovery' = FALSE /\ phase' = "done"
                /\ UNCHANGED <<empty, named, acknowledged, namedAttempted, candidateEligible>>
ReadCandidate == /\ ~candidateEligible /\ ~acknowledged /\ candidateEligible' = TRUE
                 /\ UNCHANGED <<phase, empty, recovery, named, acknowledged, namedAttempted>>
AutoRestore == /\ phase = "done" /\ named /\ (~acknowledged \/ Fault = "autoRestore" \/ (Fault = "staleEligibility" /\ candidateEligible))
               /\ empty' = FALSE /\ UNCHANGED <<phase, recovery, named, acknowledged, namedAttempted, candidateEligible>>
Next == Reserve \/ Commit \/ Cleanup \/ NamedCleanup \/ Fail \/ EarlyCleanup \/ AutoRestore \/ ReadCandidate
RecoverySafe == ~recovery => acknowledged /\ empty
ResetStaysEmpty == acknowledged => empty
NamedCleanupAttempted == phase # "done" \/ ~acknowledged \/ namedAttempted
Spec == Init /\ [][Next]_vars
=============================================================================
