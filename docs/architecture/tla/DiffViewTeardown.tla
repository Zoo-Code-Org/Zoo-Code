---- MODULE DiffViewTeardown ----
\* Provider-side rollback recovery and the revert report (DiffViewProvider). Source: revertChanges (Promise<boolean>
\* at #1930), captureRollbackRecoveryContext, attemptRollbackRecovery. Sink: RollbackRecoveryContext, the teardown


\* report, session and editing state. Failures F1..F3, one sentence each:
\*  F1  The revert report is lost before the consumer reads it, so a later teardown reverts again or reports wrongly.


\*  F2  The recovery context captures the session identity late, so the check compares a session that was not recovered.
\*  F3  A session opened during an awaited rollback is cleared blindly or superseded with no identity check.


\* Invariants: F1 RevertReportedOnce and ConsumedMatchesOracle, F2 ContextIdentityCaptured,
\* F3 SessionIdentityChecked (~lostNewerEdit). EXPECTED: base cfg passes clean; each variant violates only its

\* named invariant; low hundreds of states.

\* Configs: DiffViewTeardown.cfg (Mode ProviderTeardown, must pass) plus variants .RevertReportLost (F1),
\* .ContextCapturedLate (F2), .SessionClearedBlindly (F3), .WrongOutcome (F1 consumed value); Mode default in

\* the body, MC module maps variants.

\* Ratchet: PR 2963 rounds 2026-12-13 15:15 and 18:30: 2 covered, 6 added, 1 gap. Covered: MC placement by the
\* MC extraction. Added: clear detector, consumed report, release vacuity, F4 view, both ratchet records.

\* Gap: liveness (eventual warning after a failed revert; safety-only model, no fairness).

\* Result: EXPECTED held. Base cfg passes clean at 90 distinct states. Each variant fails exactly its named
\* invariant: .RevertReportLost 2 states, .ContextCapturedLate 17, .SessionClearedBlindly 33, .WrongOutcome 7.

\* Null result plus ratchet growth. Cost: the five-config gate ran about 4 s wall (TLC 2.19); authoring and
\* iteration about 25 agent minutes; ratchet fix about 30 agent minutes.


\* Adjacency: WriteToFileStreamState.tla holds RevertBeforeRelease; StreamReadCancellation.tla shares the pattern.
\* Not modeled: taskRollbackFailures recording, placeholder ownership, and open-time re-open guards (all #1932).



EXTENDS Naturals

Mode == "ProviderTeardown"

\* Two sessions are enough for the identity interactions (folder run rule 4).
Sessions == {"s1", "s2"}
SessionId == Sessions \cup {"none"}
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
  /\ session = "none"
  /\ ctx = "none"
  /\ capturedAt = "none"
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

\* A session opens. It may open during an awaited rollback (the reviewer model at #1930:755).
Open(s) ==
  /\ s \in Sessions
  /\ session' = s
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

\* reset() clears the editing state while a rollback is pending. A mismatched clear (ctx # session)
\* records lostNewerEdit in every mode; fixed modes clear only when ctx = session, ClearBlindly anyway.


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
  RunRevert \/ ConsumeReport \/ BeginRollback \/ ResolveRollback \/ Clear
  \/ (\E s \in Sessions : Open(s))

Spec == Init /\ [][Next]_vars

RevertReportedOnce == reverts <= 1 /\ (reverts >= 1 => reportDelivered)
ConsumedMatchesOracle == consumedOk = "none" \/ consumedOk = revertRan
ContextIdentityCaptured == ctx = capturedAt
SessionIdentityChecked == ~lostNewerEdit

====
