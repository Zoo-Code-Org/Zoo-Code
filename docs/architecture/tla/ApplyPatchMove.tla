---- MODULE ApplyPatchMove ----
\* Source: parsePatch receives a patch with an optional Move to header.
\* Sink: ApplyPatchTool may write a destination and delete a source.
\* Failure: a Move to patch reaches the file operation path.
\* Invariant: Move to patches fail before file operations.
\* Expect: the base passes and the AcceptMove fault fails.
\* Review ratchet: #3015 Claude 02936a2a found a move display fault.
\* Claude 6ce416da found unsafe Add/Delete guidance; the error omits it.
\* Gaps: unsafe multi-operation advice, mode paths, and update save behavior.
\* Ratchet count: covered 1, added 0, gap 3. Real-code tests check gaps.
\* Path aliases are an oracle; real-code tests check the parser boundary.
\* Cost: one small model and one fault check.
\* Result: base 10 distinct states pass; AcceptMove fails after a write.

CONSTANT AcceptMove
VARIABLES operation, accepted, wrote
vars == <<operation, accepted, wrote>>

Init ==
    /\ operation \in {"move", "update", "add", "delete"}
    /\ accepted = FALSE
    /\ wrote = FALSE

Parse ==
    /\ ~accepted /\ ~wrote
    /\ (operation # "move" \/ AcceptMove)
    /\ accepted' = TRUE
    /\ UNCHANGED <<operation, wrote>>

Execute ==
    /\ accepted /\ ~wrote
    /\ wrote' = TRUE
    /\ UNCHANGED <<operation, accepted>>

Next == Parse \/ Execute
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ operation \in {"move", "update", "add", "delete"}
    /\ accepted \in BOOLEAN
    /\ wrote \in BOOLEAN
NoMoveExecution == operation = "move" => ~wrote
NormalPatchAvailable ==
    (operation # "move" /\ ~accepted) => ENABLED Parse
====
