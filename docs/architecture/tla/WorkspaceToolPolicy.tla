\* Models ApplyPatchTool source reads, preview, and approved moves.
\* Expect source checks before preparation and no source edits on refusal.
\* A move must not write and unlink when both names name the same file.
\* Cost: one move. Source permission and file identity are inputs.
\* PR #2753 keeps move admission within the original workspace spelling.
\* The model treats the native check and the original boundary as inputs.
\* #2753 review 6449018216 adds a result check after the source deletion.
\* Expect a deletion failure to leave the destination written and report an error.
\* TLC passed 11 states. All five fault controls violated their invariants.
\* Review ratchet: covered 0, added 1, gap 0.
---- MODULE WorkspaceToolPolicy ----
CONSTANT CanPrepare(_), MoveUsesEditor, CanWriteMove(_, _), ReportMove(_)
VARIABLES phase, sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted
vars == <<phase, sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted>>
Init == /\ phase = "start" /\ sourceEdited = FALSE /\ sourceAllowed \in BOOLEAN /\ sameFile = FALSE /\ insideNamedRoot = FALSE /\ sourceDeleted = FALSE
Prepare == phase = "start" /\ CanPrepare(sourceAllowed)
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted>>
AskMove == phase = "read" /\ phase' = "approval" /\ sourceEdited' = MoveUsesEditor
           /\ UNCHANGED <<sourceAllowed, sameFile, insideNamedRoot, sourceDeleted>>
DenyMove == phase = "approval" /\ phase' = "denied" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted>>
ApproveMove == /\ phase = "approval" /\ sameFile' \in BOOLEAN /\ insideNamedRoot' \in BOOLEAN
               /\ phase' = IF CanWriteMove(sameFile', insideNamedRoot') THEN "written" ELSE "refused"
               /\ UNCHANGED <<sourceAllowed, sourceEdited, sourceDeleted>>
FinishMove == /\ phase = "written" /\ sourceDeleted' \in BOOLEAN
              /\ phase' = ReportMove(sourceDeleted')
              /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot>>
Next == Prepare \/ AskMove \/ DenyMove \/ ApproveMove \/ FinishMove
Spec == Init /\ [][Next]_vars
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~sourceEdited
DistinctMove == phase \in {"written", "moved", "partial"} => ~sameFile
MoveStaysInNamedRoot == phase \in {"written", "moved", "partial"} => insideNamedRoot
MoveSuccessRequiresDeletion == phase = "moved" => sourceDeleted
====
