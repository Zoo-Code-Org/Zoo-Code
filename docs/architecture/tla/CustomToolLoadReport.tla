---------------------- MODULE CustomToolLoadReport ----------------------
(* Sources: buildNativeToolsArrayWithRestrictions and refreshCustomTools load results.
Sink: customToolsResult.error. The loader and transport are oracles. *)
(* PR #2485, supplied review finding 2. Failure: A load failure never reaches the UI.
Invariant: Each failed file appears in the emitted error rows. *)
(* Expectation: Dropping failed rows violates the invariant. Empty and partial success results remain valid.
The review arrived before this invariant. This is a review ratchet addition. *)
(* Ratchet: Added 1, review finding 2 at 0c14b2cf13. No thread identifier was supplied.
Findings: The fixed model passes eight states. DropFailures violates FailuresReachUI. No new defect was found. *)
(* Replay: The refresh test fails on the old handler. Both reporting paths pass failure and empty-result cases.
The refresh test also checks that a successful tool remains in the result. *)
(* Cost: Included in the recovery review cost. One agent. No delegates.
This model checks delivery policy. It does not check compiler error text or transport reliability. *)
EXTENDS FiniteSets
CONSTANT ReportFailures
VARIABLES failed, reported, done
vars == <<failed, reported, done>>
Init == /\ failed \in SUBSET {"env", "source"} /\ reported = {} /\ done = FALSE
Deliver == /\ ~done /\ done' = TRUE
           /\ reported' = IF ReportFailures THEN failed ELSE {}
           /\ UNCHANGED failed
Spec == Init /\ [][Deliver]_vars
FailuresReachUI == done => reported = failed
=============================================================================
