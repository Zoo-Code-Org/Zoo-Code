\* Models ApplyPatchTool source reads and move approval.
\* Expect policy checks before a source read and no editor change on move refusal.
\* Cost: one file move with an allowed or denied source.
\* TLC explored five normal states. The source-check and live-preview faults fail.
\* No additional implementation defect was found by this model.
---- MODULE WorkspaceToolPolicy ----
CONSTANT CanPrepare(_), MoveUsesEditor
VARIABLES phase, sourceAllowed, sourceEdited
vars == <<phase, sourceAllowed, sourceEdited>>
Init == /\ phase = "start" /\ sourceEdited = FALSE /\ sourceAllowed \in BOOLEAN
Prepare == phase = "start" /\ CanPrepare(sourceAllowed)
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, sourceEdited>>
AskMove == phase = "read" /\ phase' = "approval" /\ sourceEdited' = MoveUsesEditor /\ UNCHANGED sourceAllowed
DenyMove == phase = "approval" /\ phase' = "denied" /\ UNCHANGED <<sourceAllowed, sourceEdited>>
Next == Prepare \/ AskMove \/ DenyMove
Spec == Init /\ [][Next]_vars
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~sourceEdited
====
