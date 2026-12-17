---- MODULE WorktreeCopyReport ----
(* PR #2988 review4970155494: pending copy enters report teardown.
   Sink: report snapshot and fixture removal. Copy completion is an oracle. *)
(* Expect late copy completion to change a live report or race with cleanup.
   NoRemoveWhileCopying and PendingSnapshotStaysPending oppose those failures.
   The model checks report ownership, not child-process cancellation. *)
(* Cost: about 20 minutes. This is a review ratchet, not a new model finding.
   Report-write failure is an oracle; both paths must reach cleanup selection. *)
(* Results: base 14 states passes. Three faults fail. Four helper faults
   fail tests. Real failure and unsettled-copy replays preserve both rows
   or retain the fixture. The model found no independent new defect. *)
CONSTANTS LiveReport, RemoveBusyFixture, SkipFailureCleanup
VARIABLES copying, phase, busyAtSnapshot, removed
vars == <<copying, phase, busyAtSnapshot, removed>>
Init == /\ copying = TRUE /\ phase = "start"
        /\ busyAtSnapshot = FALSE /\ removed = FALSE
Settle == /\ copying /\ copying' = FALSE
          /\ UNCHANGED <<phase, busyAtSnapshot, removed>>
Snapshot == /\ phase = "start" /\ phase' = "snapshot"
            /\ busyAtSnapshot' = copying /\ UNCHANGED <<copying, removed>>
WriteReport == /\ phase = "snapshot" /\ phase' \in {"written", "writeFailed"}
               /\ UNCHANGED <<copying, busyAtSnapshot, removed>>
Cleanup == /\ phase \in {"written", "writeFailed"} /\ phase' = "closed"
           /\ removed' = ((~busyAtSnapshot \/ RemoveBusyFixture) /\ (~SkipFailureCleanup \/ phase # "writeFailed"))
           /\ UNCHANGED <<copying, busyAtSnapshot>>
Reported == IF (IF LiveReport THEN copying ELSE busyAtSnapshot) THEN "unsettled" ELSE "copied"
Next == Settle \/ Snapshot \/ WriteReport \/ Cleanup
SettledFixtureRemoved == phase = "closed" /\ ~busyAtSnapshot => removed
NoRemoveWhileCopying == copying => ~removed
PendingSnapshotStaysPending == phase # "start" /\ busyAtSnapshot => Reported = "unsettled"
====
