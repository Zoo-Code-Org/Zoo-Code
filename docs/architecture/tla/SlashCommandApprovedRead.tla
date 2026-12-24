---- MODULE SlashCommandApprovedRead ----
\* Source: getCommand selects a file and asks for approval.
\* Sink: loadCommandFile reads the selected file after approval.
\* Failure: a changed file is read under an earlier approval.
\* Expectation: a path-only check permits the changed read.
\* Finding: #3028 Claude Medium path-only approval; the fault config fails.
\* Cost: safe 6 states pass; NoRevision 6 states fails.
\* Limit: file identity and content revision are oracles. Tests check real code.
CONSTANT CheckRevision
VARIABLES phase, changed, approved, read
vars == <<phase, changed, approved, read>>

Init == /\ phase = "waiting"
        /\ changed = FALSE
        /\ approved = FALSE
        /\ read = FALSE

Change == /\ phase \in {"waiting", "approved"}
          /\ ~changed
          /\ changed' = TRUE
          /\ UNCHANGED <<phase, approved, read>>

Approve == /\ phase = "waiting"
           /\ phase' = "approved"
           /\ approved' = TRUE
           /\ UNCHANGED <<changed, read>>

Read == /\ phase = "approved"
        /\ phase' = "done"
        /\ read' = (~CheckRevision \/ ~changed)
        /\ UNCHANGED <<changed, approved>>

Next == Change \/ Approve \/ Read
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"waiting", "approved", "done"}
          /\ changed \in BOOLEAN /\ approved \in BOOLEAN /\ read \in BOOLEAN
NoEarlyRead == read => approved
NoChangedRead == read => ~changed
====
