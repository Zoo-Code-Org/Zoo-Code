---- MODULE ApplyPatchSequence ----
\* Source: ApplyPatchTool.execute processes the ordered file changes.
\* Sink: handleDeleteFile can remove the source after an earlier Add.
\* Failure: a failed or rejected first change is followed by Delete.
\* Invariant: a failed first change leaves the source in place.
\* Expect: the base passes; the ContinueOnFailure fault fails.
\* Review: #3015 Claude 40127a03 found sequence and result faults.
\* Ratchet: covered 1, added 1, gap 2. Mode paths need parser tests.
\* Feedback text and images are checked by real dispatch tests.
\* Cost: six state variables, three TLC runs, and four code test suites.
\* Result: base 30 states pass; each fault violates its invariant.

CONSTANTS ContinueOnFailure, FirstOnlyReport
VARIABLES outcome, secondOutcome, firstDone, deleteRan, sourceExists, report
vars == <<outcome, secondOutcome, firstDone, deleteRan, sourceExists, report>>

Init ==
    /\ outcome \in {"success", "rejected", "failed"}
    /\ secondOutcome \in {"success", "rejected", "failed"}
    /\ firstDone = FALSE
    /\ deleteRan = FALSE
    /\ sourceExists = TRUE
    /\ report = "none"

FirstChange ==
    /\ ~firstDone
    /\ firstDone' = TRUE
    /\ UNCHANGED <<outcome, secondOutcome, deleteRan, sourceExists, report>>

Delete ==
    /\ firstDone /\ ~deleteRan
    /\ (outcome = "success" \/ ContinueOnFailure)
    /\ deleteRan' = TRUE
    /\ sourceExists' = (secondOutcome # "success")
    /\ UNCHANGED <<outcome, secondOutcome, firstDone, report>>

Finish ==
    /\ firstDone /\ report = "none"
    /\ (outcome # "success" \/ deleteRan)
    /\ report' = IF outcome # "success" THEN "partial"
                  ELSE IF secondOutcome = "success" \/ FirstOnlyReport THEN "full"
                  ELSE "partial"
    /\ UNCHANGED <<outcome, secondOutcome, firstDone, deleteRan, sourceExists>>

Next == FirstChange \/ Delete \/ Finish
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ outcome \in {"success", "rejected", "failed"}
    /\ secondOutcome \in {"success", "rejected", "failed"}
    /\ firstDone \in BOOLEAN
    /\ deleteRan \in BOOLEAN
    /\ sourceExists \in BOOLEAN
    /\ report \in {"none", "partial", "full"}
StopAfterFailure == (firstDone /\ outcome # "success") => (sourceExists /\ ~deleteRan)
SuccessfulChangeCanContinue == (firstDone /\ outcome = "success" /\ ~deleteRan) => ENABLED Delete
ReportAccurate == report = "full" => (outcome = "success" /\ secondOutcome = "success" /\ deleteRan)
====
