---- MODULE WorktreeCopyReport ----
(* PR #2988 review4970155494: pending copy enters report teardown.
   Sink: report snapshot and fixture removal. Copy completion is an oracle. *)
(* Expect late copy completion to change a live report or race with cleanup.
   NoRemoveWhileCopying and PendingSnapshotStaysPending oppose those failures.
   The model checks report ownership, not child-process cancellation. *)
(* Cost: about 40 minutes across the report revisions. This is a review ratchet, not a new model finding.
   Report-write failure is an oracle; both paths must reach cleanup selection. *)
(* Results: base 19 states passes. Five faults fail. Four original helper faults
   fail tests. Real failure and unsettled-copy replays preserve both rows
   or retain the fixture. The model found no independent new defect. *)
(* Full review6402102371 adds error preservation. Expect cleanup failure
   to hide a report failure in the old finally path. This is a review ratchet.
   All test bodies now register. Raw, control and candidate timeout replays pass.
   Two new helper faults fail tests. No new defect was found by this model. *)
(* Review6402102371: covered=1, added=1, gap=4. Cleanup order is covered.
   Error preservation is added. Probe paths, lookup order, prose and caller
   registration are gaps. Real tests and timeout replays check the callers. *)
(* Claude66f82d78: covered=0, added=0, gap=3. Markdown shape, primary
   lookup order and report wording are outside this ownership model.
   The generated-table regression fails before the fix. No new model finding. *)
(* Review6402580504: expect a settled copy to keep its fixture when the
   report captured it busy. Add BusySnapshotRetained through the ratchet. *)
(* Ratchet: covered=1, added=1, gap=3. Writer order is covered. Busy snapshot
   retention is added. Control rows, case labels and CI isolation are gaps. *)
(* Review6402838401: expect a later pending key to hide an earlier error.
   Scope: one completed diagnostic and a later matching measurement. *)
(* Ratchet: covered=0, added=1, gap=1. Completed observation errors are added.
   Reverse workflow dependencies are a gap; actual YAML tests check them. *)
(* Cost for this ratchet: about 10 minutes with real timeout replays.
   Derive error inclusion from the snapshot; no extra state variable is needed. *)
(* Base19states and five faults have expected results. The model found no
   independent defect. The real replay keeps an error row and an unsettled row. *)
(* Claudeff327ff68: covered=1, added=0, gap=1. The diagnostic predicate
   includes unsafe status and workflow/probe errors. Unit tests check classes. *)
(* Early assertion publication is a caller gap; a real first-iteration failure
   replay checks it. The report model starts with a recorded diagnostic. *)
CONSTANTS LiveReport, RemoveBusyFixture, SkipFailureCleanup, DropReportError, DropCompletedError
VARIABLES copying, phase, busyAtSnapshot, removed, reportFailed, cleanupFailed
vars == <<copying, phase, busyAtSnapshot, removed, reportFailed, cleanupFailed>>
Init == /\ copying = TRUE /\ phase = "start"
        /\ busyAtSnapshot = FALSE /\ removed = FALSE /\ reportFailed = FALSE /\ cleanupFailed = FALSE
Settle == /\ copying /\ copying' = FALSE
          /\ UNCHANGED <<phase, busyAtSnapshot, removed, reportFailed, cleanupFailed>>
Snapshot == /\ phase = "start" /\ phase' = "snapshot"
            /\ busyAtSnapshot' = copying
            /\ UNCHANGED <<copying, removed, reportFailed, cleanupFailed>>
WriteReport == /\ phase = "snapshot" /\ phase' = "emitted"
               /\ reportFailed' \in BOOLEAN
               /\ UNCHANGED <<copying, busyAtSnapshot, removed, cleanupFailed>>
Cleanup == /\ phase = "emitted" /\ phase' = "closed"
           /\ cleanupFailed' \in (IF busyAtSnapshot THEN {FALSE} ELSE BOOLEAN)
           /\ removed' = ((~busyAtSnapshot \/ RemoveBusyFixture)
                /\ (~SkipFailureCleanup \/ ~reportFailed) /\ ~cleanupFailed')
           /\ UNCHANGED <<copying, busyAtSnapshot, reportFailed>>
Errors == (IF reportFailed /\ ~(DropReportError /\ cleanupFailed) THEN {"report"} ELSE {})
          \cup (IF cleanupFailed THEN {"cleanup"} ELSE {})
ReportFailurePreserved == phase = "closed" /\ reportFailed => "report" \in Errors
Reported == IF (IF LiveReport THEN copying ELSE busyAtSnapshot) THEN "unsettled" ELSE "copied"
Next == Settle \/ Snapshot \/ WriteReport \/ Cleanup
SettledFixtureRemoved == phase = "closed" /\ ~busyAtSnapshot /\ ~cleanupFailed => removed
CompletedObservationErrorIncluded == ~(DropCompletedError /\ busyAtSnapshot)
CompletedObservationErrorPreserved == phase # "start" => CompletedObservationErrorIncluded
BusySnapshotRetained == busyAtSnapshot => ~removed
NoRemoveWhileCopying == copying => ~removed
PendingSnapshotStaysPending == phase # "start" /\ busyAtSnapshot => Reported = "unsettled"
====
