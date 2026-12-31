---- MODULE CatalogProfileMutation ----
(* Source: saveAndActivateConfig and activateProfile. Sink: the committed profile catalog.
   A save that selects a profile must publish its record and both selections together.
   Cost: one save and one acknowledgement outcome. Storage is an oracle. *)
(* Result: base passed in 6 states. SplitCommit, StaleName, EmptyName, and ReuseKey
   failed their invariants in 3, 4, 5, and 6 states. No new failure in the base model. *)
(* PR #3092 Claude review 0e9dfa38: Save uses the confirmed name after rename,
   and setup with no selection uses an unused name. API endpoint changes must not reuse a saved key.
   Expected: removing any guard admits the invalid save. Each source runs one save. *)
CONSTANTS SplitCommit, StaleName, EmptyName, ReuseKey
VARIABLES record, selected, mode, phase
vars == <<record, selected, mode, phase>>
Init == /\ record = "old" /\ selected = "old" /\ mode = "old" /\ phase = "pending"
Commit == /\ phase = "pending" /\ phase' = "done"
          /\ \/ UNCHANGED <<record, selected, mode>>
             \/ /\ record' = "new" /\ selected' = "new"
                /\ mode' = IF SplitCommit THEN "old" ELSE "new"
RenameSave == /\ phase = "pending" /\ phase' = "rename"
              /\ record' = IF StaleName THEN "old" ELSE "renamed"
              /\ selected' = "renamed" /\ mode' = "renamed"
SetupSave == /\ phase = "pending" /\ phase' = "setup"
             /\ record' = IF EmptyName THEN "" ELSE "default 2"
             /\ selected' = record' /\ mode' = record'
EndpointSave == /\ phase = "pending" /\ phase' = "endpoint"
                /\ record' = IF ReuseKey THEN "old-key" ELSE "no-key"
                /\ UNCHANGED <<selected, mode>>
Spec == Init /\ [][Commit \/ RenameSave \/ SetupSave \/ EndpointSave]_vars
ConsistentSelection == phase \in {"pending", "done"} => record = selected /\ record = mode
ConfirmedName == phase = "rename" => record = "renamed"
AvailableName == phase = "setup" => record = "default 2"
BoundKey == phase = "endpoint" => record = "no-key"
====
