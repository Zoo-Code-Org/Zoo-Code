---- MODULE CatalogProfileMutation ----
(* Source: saveAndActivateConfig and activateProfile. Sink: the committed profile catalog.
   A save that selects a profile must publish its record and both selections together.
   Cost: one save and one acknowledgement outcome. Storage is an oracle. *)
(* Result: base passed in 3 states. SplitCommit failed ConsistentSelection in 3 states. *)
CONSTANT SplitCommit
VARIABLES record, selected, mode, phase
vars == <<record, selected, mode, phase>>
Init == /\ record = "old" /\ selected = "old" /\ mode = "old" /\ phase = "pending"
Commit == /\ phase = "pending" /\ phase' = "done"
          /\ \/ UNCHANGED <<record, selected, mode>>
             \/ /\ record' = "new" /\ selected' = "new"
                /\ mode' = IF SplitCommit THEN "old" ELSE "new"
Spec == Init /\ [][Commit]_vars
ConsistentSelection == record = selected /\ record = mode
====
