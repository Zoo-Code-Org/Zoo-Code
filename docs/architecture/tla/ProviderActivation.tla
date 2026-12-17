---- MODULE ProviderActivation ----
(* PR #2990 review ratchet. Source: activateProviderProfileUnlocked.
   Sink: named pointer, mode default, active record, runtime handler.
   Failure: a named or mode write rejects after the active record changed.
   Invariant: an active commit requires both earlier writes to succeed.
   Expected: active-first ordering fails when a later named write rejects.
   A rejected canonical store can have an unknown durable outcome. It is not
   modeled as rollback. Any started write requires a partial-write message.
   Read-only task history selection has no storage action in this model.
   Fallback selection reads one saved map; bound validation before writes is
   covered by ProviderProfileSwitch. The lookup count is a performance gap.
   Read and queue cancellation happen before the storage actions.
   getProfile waits for prior writes, then reads without joining the writer
   queue. Real-manager replay checks that a parked read cannot block a save.
   Manager queue scheduling is a gap in this action-level projection.
   Outcome oracles distinguish read failure from started-write failure.
   Ratchet: a mode-only restore must keep its saved profile name with its
   credentials. Expected: the old name would send the pair to the wrong
   named profile on Save. One grouped object and a copied HistoryItem keep
   the sources equal without mutating the caller. The unit test checks both.
   Results: base passes (15 states); all five sabotages fail.
   Unit replays cover support-store rejection, timed-out reads, and a stale
   history restore that must pass the selected pair directly to Task.
   Cost: about 20 minutes for the ordering, read-only path, and replays.
   Unknown canonical durability is a gap here; ProviderRevision models the
   reservation and complete record. The model is an abstraction, not code.
*)
CONSTANTS ActiveFirst, IgnoreReadCancellation, WriteDuringRestore, ReportPartial, KeepRestoredName
VARIABLES phase, named, mode, active, outcome, writeStarted, partialShown, readOutcome
vars == <<phase,named,mode,active,outcome,writeStarted,partialShown,readOutcome>>
Init == /\ phase = "read" /\ named = FALSE /\ mode = FALSE
        /\ active = FALSE /\ outcome = "pending"
        /\ writeStarted = FALSE /\ partialShown = FALSE
        /\ readOutcome \in {"success","cancelled","restore"}
Read == /\ phase = "read" /\ phase' = IF (readOutcome = "cancelled" /\ ~IgnoreReadCancellation) \/ (readOutcome = "restore" /\ ~WriteDuringRestore)
                              THEN "done" ELSE IF ActiveFirst THEN "active" ELSE "named"
        /\ UNCHANGED <<named,mode,active,outcome,writeStarted,partialShown,readOutcome>>
Named == /\ phase = "named" /\ named' = TRUE /\ writeStarted' = TRUE
         /\ phase' = "mode" /\ UNCHANGED <<mode,active,outcome,partialShown,readOutcome>>
Mode == /\ phase = "mode" /\ mode' = TRUE /\ writeStarted' = TRUE
        /\ phase' = IF ActiveFirst THEN "done" ELSE "active"
        /\ UNCHANGED <<named,active,outcome,partialShown,readOutcome>>
Active == /\ phase = "active" /\ active' = TRUE /\ writeStarted' = TRUE
          /\ phase' = IF ActiveFirst THEN "named" ELSE "done"
          /\ UNCHANGED <<named,mode,outcome,partialShown,readOutcome>>
Fail == /\ phase \in {"read","named","mode","active"}
        /\ outcome' = "failed" /\ phase' = "error"
        /\ writeStarted' = (writeStarted \/ phase # "read")
        /\ partialShown' = (ReportPartial /\ (writeStarted \/ phase # "read"))
        /\ UNCHANGED <<named,mode,active,readOutcome>>
Next == Read \/ Named \/ Mode \/ Active \/ Fail
ActiveRequiresSavedSelection == active => named /\ mode
PartialWritesReported == outcome = "failed" /\ writeStarted => partialShown
ReadOnlyDoesNotWrite == readOutcome = "restore" => ~named /\ ~mode /\ ~active
CancelledReadDoesNotWrite == readOutcome = "cancelled" => ~named /\ ~mode /\ ~active
RestoreName == IF KeepRestoredName THEN "saved" ELSE "current"
RestoreCredentialSource == "saved"
RestoredProfileIdentity == readOutcome = "restore" /\ phase = "done" => RestoreName = RestoreCredentialSource
Spec == Init /\ [][Next]_vars
====
