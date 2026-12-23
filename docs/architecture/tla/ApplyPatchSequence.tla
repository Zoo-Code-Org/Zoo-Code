---- MODULE ApplyPatchSequence ----
\* Source: ApplyPatchTool.execute processes the ordered file changes.
\* Sink: handleDeleteFile can remove the source after an earlier Add.
\* Failure: a failed or rejected first change is followed by Delete.
\* Invariant: a failed first change leaves the source in place.
\* Expect: the base passes; the ContinueOnFailure fault fails.
\* Review: #3015 Claude 40127a03 found the Add and Delete sequence fault.
\* Ratchet: covered 1, added 0, gap 1. Mode paths need real parser tests.
\* Cost: four state variables, two TLC runs, and two code test suites.
\* Result: base 7 states pass; fault violates StopAfterFailure.

CONSTANT ContinueOnFailure
VARIABLES outcome, firstDone, deleteRan, sourceExists
vars == <<outcome, firstDone, deleteRan, sourceExists>>

Init ==
    /\ outcome \in {"success", "rejected", "failed"}
    /\ firstDone = FALSE
    /\ deleteRan = FALSE
    /\ sourceExists = TRUE

FirstChange ==
    /\ ~firstDone
    /\ firstDone' = TRUE
    /\ UNCHANGED <<outcome, deleteRan, sourceExists>>

Delete ==
    /\ firstDone /\ ~deleteRan
    /\ (outcome = "success" \/ ContinueOnFailure)
    /\ deleteRan' = TRUE
    /\ sourceExists' = FALSE
    /\ UNCHANGED <<outcome, firstDone>>

Next == FirstChange \/ Delete
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ outcome \in {"success", "rejected", "failed"}
    /\ firstDone \in BOOLEAN
    /\ deleteRan \in BOOLEAN
    /\ sourceExists \in BOOLEAN
StopAfterFailure == (firstDone /\ outcome # "success") => (sourceExists /\ ~deleteRan)
SuccessfulChangeCanContinue == (firstDone /\ outcome = "success" /\ ~deleteRan) => ENABLED Delete
====
