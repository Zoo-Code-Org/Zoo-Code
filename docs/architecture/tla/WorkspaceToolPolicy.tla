\* Models ApplyPatchTool source reads, preview, and approved moves.
\* Expect source checks before preparation and no source edits on refusal.
\* A move must not write and unlink when both names name the same file.
\* Cost: one move. Source permission and file identity are inputs.
\* PR #2753 keeps move admission within the original workspace spelling.
\* The model treats the native check and the original boundary as inputs.
\* #2753 review 6449018216 adds a result check after the source deletion.
\* Expect a deletion failure to leave the destination written and report an error.
\* Review 6449588873: check the entry parent and the open destination.
\* TLC passed 17 states. All seven fault controls broke their invariants.
\* Review ratchet: covered 0, added 3, gap 0.
---- MODULE WorkspaceToolPolicy ----
CONSTANT CanPrepare(_), MoveUsesEditor, CanWriteMove(_, _), ReportMove(_), AllowEntry(_), AllowOpen(_)
VARIABLES phase, sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted, entryInside, openMatches
vars == <<phase, sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted, entryInside, openMatches>>
Init == /\ phase = "start" /\ sourceEdited = FALSE /\ sourceAllowed \in BOOLEAN /\ sameFile = FALSE /\ insideNamedRoot = FALSE /\ sourceDeleted = FALSE /\ entryInside = FALSE /\ openMatches = FALSE
Prepare == phase = "start" /\ CanPrepare(sourceAllowed)
           /\ phase' = "read" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted, entryInside, openMatches>>
AskMove == phase = "read" /\ phase' = "approval" /\ sourceEdited' = MoveUsesEditor
           /\ UNCHANGED <<sourceAllowed, sameFile, insideNamedRoot, sourceDeleted, entryInside, openMatches>>
DenyMove == phase = "approval" /\ phase' = "denied" /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted, entryInside, openMatches>>
ApproveMove == /\ phase = "approval" /\ sameFile' \in BOOLEAN /\ insideNamedRoot' \in BOOLEAN
               /\ phase' = IF CanWriteMove(sameFile', insideNamedRoot') THEN "checked" ELSE "refused"
               /\ UNCHANGED <<sourceAllowed, sourceEdited, sourceDeleted, entryInside, openMatches>>
RemoveEntry == /\ phase = "start" /\ entryInside' \in BOOLEAN
               /\ phase' = IF AllowEntry(entryInside') THEN "unlinked" ELSE "askOutside"
               /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted, openMatches>>
OpenDestination == /\ phase = "checked" /\ openMatches' \in BOOLEAN
                   /\ phase' = IF AllowOpen(openMatches') THEN "written" ELSE "refused"
                   /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, sourceDeleted, entryInside>>
FinishMove == /\ phase = "written" /\ sourceDeleted' \in BOOLEAN
              /\ phase' = ReportMove(sourceDeleted')
              /\ UNCHANGED <<sourceAllowed, sourceEdited, sameFile, insideNamedRoot, entryInside, openMatches>>
Next == Prepare \/ AskMove \/ DenyMove \/ ApproveMove \/ OpenDestination \/ FinishMove \/ RemoveEntry
Spec == Init /\ [][Next]_vars
ValidateBeforeRead == phase = "read" => sourceAllowed
NoRejectedPreview == phase = "denied" => ~sourceEdited
DistinctMove == phase \in {"written", "moved", "partial"} => ~sameFile
MoveStaysInNamedRoot == phase \in {"written", "moved", "partial"} => insideNamedRoot
MoveSuccessRequiresDeletion == phase = "moved" => sourceDeleted
OutsideEntryNeedsApproval == phase = "unlinked" => entryInside
WriteUsesCheckedFile == phase \in {"written", "moved", "partial"} => openMatches
====
