\* Models ApplyPatchTool source reads, preview, and approved moves.
\* Expect source checks before preparation and no source edits on refusal.
\* A move must not write and unlink when both names name the same file.
\* Cost: one move. Source permission and file identity are inputs.
\* PR #2753 keeps move admission within the original workspace spelling.
\* The model treats the native check and the original boundary as inputs.
\* TLC passed 9 states. All four fault controls violated their invariants.
---- MODULE WorkspaceToolPolicy ----
CONSTANT CanPrepare(_), MoveUsesEditor, CanWriteMove(_, _)
VARIABLES phase, sourceAllowed, sourceEdited, sameFile, insideNamedRoot
vars == <<phase, sourceAllowed, sourceEdited, sameFile, insideNamedRoot>>
Init == /\ phase = "start" /\ sourceEdited = FALSE /\ sourceAllowed \in BOOLEAN /\ sameFile = FALSE /\ insideNamedRoot = FALSE
Prepare == phase = "start" /\ CanPrepare(sourceAllowed)
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot>>
AskMove == phase = "read" /\ phase' = "approval" /\ sourceEdited' = MoveUsesEditor
           /\ UNCHANGED <<sourceAllowed, sameFile, insideNamedRoot>>
DenyMove == phase = "approval" /\ phase' = "denied" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot>>
ApproveMove == /\ phase = "approval" /\ sameFile' \in BOOLEAN /\ insideNamedRoot' \in BOOLEAN
               /\ phase' = IF CanWriteMove(sameFile', insideNamedRoot') THEN "moved" ELSE "refused"
               /\ UNCHANGED <<sourceAllowed, sourceEdited>>
Next == Prepare \/ AskMove \/ DenyMove \/ ApproveMove
Spec == Init /\ [][Next]_vars
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~sourceEdited
DistinctMove == phase = "moved" => ~sameFile
MoveStaysInNamedRoot == phase = "moved" => insideNamedRoot
====
