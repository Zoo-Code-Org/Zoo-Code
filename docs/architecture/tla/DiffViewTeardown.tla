---- MODULE DiffViewTeardown ----
\* Design target for provider-side rollback recovery and the revert report (DiffViewProvider).
\* Status: #1930 closed without merge; main does not carry captureRollbackRecoveryContext or
\* attemptRollbackRecovery, and revertChanges returns Promise<void>. #1931 now carries the
\* transactionGeneration guard on reset(). Source: revertChanges, captureRollbackRecoveryContext,
\* attemptRollbackRecovery. Sink: RollbackRecoveryContext, the teardown report, session and editing state.
\* Failures F1..F3, one sentence each:
\*  F1  The revert report is lost before the consumer reads it, so a later teardown reverts again or reports wrongly.
\*  F2  The recovery context captures the session identity late, so the check compares a session that was not recovered.
\*  F3  A session opened during an awaited rollback is cleared blindly or superseded with no identity check.
\* Invariants: F1 RevertReportedOnce (RevertAtMostOnce /\ RevertReportDelivered) and ConsumedMatchesOracle,
\* F2 ContextIdentityCaptured, F3 SessionIdentityChecked (~lostNewerEdit).
\* EXPECTED: base cfg passes clean; each variant violates only its named invariant; low hundreds of states.
\* Configs: DiffViewTeardown.cfg (Mode ProviderTeardown, must pass) plus variants .RevertReportLost (checks
\* RevertAtMostOnce to reach the second revert in ConsumeReport), .ContextCapturedLate (F2),
\* .SessionClearedBlindly (F3), .WrongOutcome (F1 consumed value); MC module maps variants.
\* Ratchet: PR 2963 rounds 2026-12-13 15:15, 18:30, and 2026-12-28 19:37: 2 covered, 10 added, 1 gap.
\* Added (2026-12-28): design-target header, guarded-Clear note, monotonic Open id, RevertAtMostOnce check.
\* Gap: liveness (eventual warning after a failed revert; safety-only model, no fairness).
\* Result: EXPECTED held. Base cfg passes clean at 80 distinct states (227 generated, exit 0).
\* Variants fail exactly their named invariant (exit 12): .RevertReportLost 6 states (RevertAtMostOnce),
\* .ContextCapturedLate 13 (ContextIdentityCaptured), .SessionClearedBlindly 25 (SessionIdentityChecked),
\* .WrongOutcome 6 (ConsumedMatchesOracle).
\* Command: java -cp <tla2tools.jar> tlc2.TLC -deadlock -metadir <dir> -config <cfg> DiffViewTeardownMC.tla
\* Cost: 5 configs ran in under 5 s wall (TLC 2.19).
\* Adjacency: WriteToFileStreamState.tla holds RevertBeforeRelease; StreamReadCancellation.tla shares the pattern.
\* Not modeled: taskRollbackFailures recording, placeholder ownership, and open-time re-open guards (all #1932).



EXTENDS Naturals

Mode == "ProviderTeardown"

\* Monotonic session ids (0 = none). Two opens distinguish a newer edit during rollback (folder run rule 4).
MaxSessions == 2
SessionId == 0..MaxSessions
\* revertChanges reports whether the revert ran: yes = ran, no = did not run.
RevertOutcome == {"none", "yes", "no"}

VARIABLES revertRan, reverts, reportDelivered, consumedOk, session, ctx, capturedAt, pending, editing, lostNewerEdit

vars == <<revertRan, reverts, reportDelivered, consumedOk, session, ctx, capturedAt, pending, editing, lostNewerEdit>>

TypeOK ==
  /\ revertRan \in RevertOutcome
  /\ reverts \in 0..2
  /\ reportDelivered \in BOOLEAN
  /\ consumedOk \in RevertOutcome
  /\ session \in SessionId
  /\ ctx \in SessionId
  /\ capturedAt \in SessionId
  /\ pending \in BOOLEAN
  /\ editing \in BOOLEAN
  /\ lostNewerEdit \in BOOLEAN

Init ==
  /\ revertRan = "none"
  /\ reverts = 0
  /\ reportDelivered = FALSE
  /\ consumedOk = "none"
  /\ session = 0
  /\ ctx = 0
  /\ capturedAt = 0
  /\ pending = FALSE
  /\ editing = FALSE
  /\ lostNewerEdit = FALSE

\* revertChanges runs once and reports its outcome. The outcome is an oracle choice TLC tries.
\* In ReportLost the report does not survive to the consumer.


RunRevert ==
  /\ reverts = 0
  /\ \E r \in {"yes", "no"} : revertRan' = r
  /\ reverts' = 1
  /\ IF Mode = "ReportLost"
       THEN reportDelivered' = FALSE
       ELSE reportDelivered' = TRUE
  /\ UNCHANGED <<session, ctx, capturedAt, pending, editing, consumedOk, lostNewerEdit>>

\* The teardown consumer reads the report and no second revert runs in the fixed modes.
\* In ReportLost the missing report drives a second revert, which is the failure F1.

\* consumedOk records the outcome the consumer takes; WrongOutcome flips yes and no.

ConsumeReport ==
  /\ reverts = 1
  /\ \/ (Mode # "ReportLost"
       /\ reportDelivered
       /\ (IF Mode = "WrongOutcome"
             THEN consumedOk' = (IF revertRan = "yes" THEN "no" ELSE "yes")
             ELSE consumedOk' = revertRan)
       /\ UNCHANGED <<revertRan, reverts, reportDelivered, session, ctx, capturedAt, pending, editing, lostNewerEdit>>)
     \/ (Mode = "ReportLost"
       /\ ~reportDelivered
       /\ \E r \in {"yes", "no"} : revertRan' = r
       /\ reverts' = 2
       /\ UNCHANGED <<reportDelivered, consumedOk, session, ctx, capturedAt, pending, editing, lostNewerEdit>>)

\* captureRollbackRecoveryContext plus attemptRollbackRecovery. The context captures the
\* session identity at capture time. ContextLate leaves ctx unset until resolution.


BeginRollback ==
  /\ ~pending
  /\ pending' = TRUE
  /\ capturedAt' = session
  /\ IF Mode = "ContextLate"
       THEN UNCHANGED ctx
       ELSE ctx' = session
  /\ UNCHANGED <<revertRan, reverts, reportDelivered, consumedOk, session, editing, lostNewerEdit>>

\* A session opens with a fresh monotonic id. It may open during an awaited rollback.
Open ==
  /\ session < MaxSessions
  /\ session' = session + 1
  /\ editing' = TRUE
  /\ UNCHANGED <<revertRan, reverts, reportDelivered, ctx, capturedAt, pending, consumedOk, lostNewerEdit>>

\* The awaited rollback resolves.
ResolveRollback ==
  /\ pending
  /\ pending' = FALSE
  /\ IF Mode = "ContextLate"
       THEN ctx' = session
       ELSE UNCHANGED ctx
  /\ UNCHANGED <<revertRan, reverts, reportDelivered, consumedOk, session, capturedAt, editing, lostNewerEdit>>

\* Models the guarded reset() design target: ctx = session matches the transactionGeneration guard in #1931.
\* Fixed modes clear only when ctx = session; ClearBlindly models an unguarded reset and sets lostNewerEdit.


Clear ==
  /\ pending
  /\ editing
  /\ IF ctx # session
       THEN lostNewerEdit' = TRUE
       ELSE UNCHANGED lostNewerEdit
  /\ \/ (Mode = "ClearBlindly"
       /\ editing' = FALSE)
   \/ (Mode # "ClearBlindly"
       /\ ctx = session
       /\ editing' = FALSE)
  /\ UNCHANGED <<revertRan, reverts, reportDelivered, consumedOk, session, ctx, capturedAt, pending>>

Next ==
  RunRevert \/ ConsumeReport \/ BeginRollback \/ ResolveRollback \/ Clear \/ Open

Spec == Init /\ [][Next]_vars

RevertAtMostOnce == reverts <= 1
RevertReportDelivered == reverts >= 1 => reportDelivered
RevertReportedOnce == RevertAtMostOnce /\ RevertReportDelivered
ConsumedMatchesOracle == consumedOk = "none" \/ consumedOk = revertRan
ContextIdentityCaptured == ctx = capturedAt
SessionIdentityChecked == ~lostNewerEdit

====
