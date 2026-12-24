---- MODULE SlashCommandApprovedRead ----
\* Source: getCommand selects a file and asks for approval.
\* Sink: loadCommandFile reads the selected file after approval.
\* Failure: a changed file is read under an earlier approval.
\* Expectation: a path-only check permits the changed read.
\* Finding: #3028 Claude Medium path-only approval; the fault config fails.
\* Failure: queued feedback grants a file read without policy or a user click.
\* Invariant: a file read requires policy approval or a user click.
\* Review ratchet: #3028 Codex Search Blocking added queued approval.
\* Cost: safe 6 states pass; NoRevision 6 and QueueApproval 8 fail.
\* Findings: one added review invariant; the old revision invariant covered one prior finding.
\* Limit: file identity and content revision are oracles. Tests check real code.
CONSTANTS CheckRevision, ProtectAsk
VARIABLES phase, changed, approved, authorizedDecision, read
vars == <<phase, changed, approved, authorizedDecision, read>>

Init == /\ phase = "waiting"
        /\ changed = FALSE
        /\ approved = FALSE
        /\ authorizedDecision = FALSE
        /\ read = FALSE

Change == /\ phase \in {"waiting", "approved"}
          /\ ~changed
          /\ changed' = TRUE
          /\ UNCHANGED <<phase, approved, authorizedDecision, read>>

Approve == /\ phase = "waiting"
           /\ phase' = "approved"
           /\ approved' = TRUE
           /\ authorizedDecision' = TRUE
           /\ UNCHANGED <<changed, read>>

QueueReply == /\ phase = "waiting"
              /\ ~ProtectAsk
              /\ phase' = "approved"
              /\ approved' = TRUE
              /\ UNCHANGED <<changed, authorizedDecision, read>>

Read == /\ phase = "approved"
        /\ phase' = "done"
        /\ read' = (~CheckRevision \/ ~changed)
        /\ UNCHANGED <<changed, approved, authorizedDecision>>

Next == Change \/ Approve \/ QueueReply \/ Read
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"waiting", "approved", "done"}
          /\ changed \in BOOLEAN /\ approved \in BOOLEAN
          /\ authorizedDecision \in BOOLEAN /\ read \in BOOLEAN
NoEarlyRead == read => approved
NoChangedRead == read => ~changed
NoQueuedRead == read => authorizedDecision
====
