\* Models ApplyPatchTool source reads, preview, and approved moves.
\* Expect source checks before preparation and no source edits on refusal.
\* A move must not write and unlink when both names name the same file.
\* Cost: one move. Source permission and file identity are inputs.
\* Added 1 for the same-file case in PR #2753 review 6433071079.
\* TLC passed 7 states. All three fault controls violated their invariants.
---- MODULE WorkspaceToolPolicy ----
CONSTANT CanPrepare(_), MoveUsesEditor, CanWriteMove(_)
VARIABLES phase, sourceAllowed, sourceEdited, sameFile
vars == <<phase, sourceAllowed, sourceEdited, sameFile>>
Init == /\ phase = "start" /\ sourceEdited = FALSE /\ sourceAllowed \in BOOLEAN /\ sameFile = FALSE
Prepare == phase = "start" /\ CanPrepare(sourceAllowed)
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile>>
AskMove == phase = "read" /\ phase' = "approval" /\ sourceEdited' = MoveUsesEditor
           /\ UNCHANGED <<sourceAllowed, sameFile>>
DenyMove == phase = "approval" /\ phase' = "denied" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile>>
ApproveMove == /\ phase = "approval" /\ sameFile' \in BOOLEAN
               /\ phase' = IF CanWriteMove(sameFile') THEN "moved" ELSE "refused"
               /\ UNCHANGED <<sourceAllowed, sourceEdited>>
Next == Prepare \/ AskMove \/ DenyMove \/ ApproveMove
Spec == Init /\ [][Next]_vars
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~sourceEdited
DistinctMove == phase = "moved" => ~sameFile
====
