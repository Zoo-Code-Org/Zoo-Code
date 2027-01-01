---- MODULE CatalogProfileMutation ----
(* Source: saveAndActivateConfig and activateProfile. Sink: the committed profile catalog.
   A save that selects a profile must publish its record and both selections together.
   Cost: one save and one acknowledgement outcome. Storage is an oracle. *)
(* Result: base passed in 6 states. SplitCommit, StaleName, EmptyName, and ReuseKey
   failed their invariants in 3, 4, 5, and 6 states before the review extensions.
   The extended base passed in 11 states. DropReviewGuards violated all five review invariants
   with TLC continuation enabled. No new failure in the base model. *)
(* PR #3092 Claude review 0e9dfa38: Save uses the confirmed name after rename,
   and setup with no selection uses an unused name. API endpoint changes must not reuse a saved key.
   Expected: removing any guard admits the invalid save. Each source runs one save. *)
(* PR #3092 Claude review 4fad27b2: tuning preserves the saved key, rename preserves
   the form edits, a display-only save preserves an empty selection, and mode restore
   sees the new mapping. PR #3092 review 31b8b2c0 extends tuning to changes within
   one service and checks that the selection preserves the window's other mode choices.
   Expected: removing the review guards admits each failure. *)
CONSTANTS SplitCommit, StaleName, EmptyName, ReuseKey, DropReviewGuards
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
TuningSave == /\ phase = "pending" /\ phase' = "tuning"
              /\ record' = IF DropReviewGuards THEN "no-key" ELSE "old-key"
              /\ UNCHANGED <<selected, mode>>
RenameDraft == /\ phase = "pending" /\ phase' = "draft"
               /\ record' = IF DropReviewGuards THEN "saved-display" ELSE "edited-display"
               /\ UNCHANGED <<selected, mode>>
DisplaySave == /\ phase = "pending" /\ phase' = "display"
               /\ selected' = IF DropReviewGuards THEN "default" ELSE "none"
               /\ UNCHANGED <<record, mode>>
RestoreMode == /\ phase = "pending" /\ phase' = "restored"
               /\ record' = "new" /\ mode' = "new"
               /\ selected' = IF DropReviewGuards THEN "old" ELSE mode'
OtherMode == /\ phase = "pending" /\ phase' = "other-mode"
             /\ record' = "new-shared-choice" /\ mode' = "startup-choice"
             /\ selected' = IF DropReviewGuards THEN record' ELSE mode'
Next == Commit \/ RenameSave \/ SetupSave \/ EndpointSave \/ TuningSave \/ RenameDraft \/ DisplaySave \/ RestoreMode \/ OtherMode
Spec == Init /\ [][Next]_vars
ConsistentSelection == phase \in {"pending", "done"} => record = selected /\ record = mode
ConfirmedName == phase = "rename" => record = "renamed"
AvailableName == phase = "setup" => record = "default 2"
BoundKey == phase = "endpoint" => record = "no-key"
TuningPreservesKey == phase = "tuning" => record = "old-key"
RenamePreservesDraft == phase = "draft" => record = "edited-display"
DisplayPreservesSelection == phase = "display" => selected = "none"
RestoredModeUsesMapping == phase = "restored" => selected = mode
OtherModeKeepsLocalChoice == phase = "other-mode" => selected = mode
====
