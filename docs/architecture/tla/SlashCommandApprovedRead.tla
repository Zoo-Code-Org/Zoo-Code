---- MODULE SlashCommandApprovedRead ----
\* Source: getCommand selects a file and asks for approval.
\* Sink: loadCommandFile reads the selected file after approval.
\* Failure: a changed file is read under an earlier approval.
\* Expectation: a path-only check permits the changed read.
\* Finding: #3028 Claude Medium path-only approval; the fault config fails.
\* Failure: queued feedback grants a file read without policy or a user click.
\* Invariant: a file read requires policy approval or a user click.
\* Review ratchet: #3028 Codex Search Blocking added queued approval.
\* Claude #3028 Medium: an ignored command entry must never be read.
\* Cost: safe 8 states pass; NoEntryIgnore 10, NoRevision 8, QueueApproval 11 fail.
\* Findings: two added review invariants; revision coverage remains, with no gap.
\* Claude #3028 Medium display-path assertion is a model gap; a real symlink test checks it.
\* Limit: file identity and content revision are oracles. Tests check real code.
CONSTANTS CheckRevision, ProtectAsk, CheckEntryIgnore
VARIABLES phase, changed, entryIgnored, approved, authorizedDecision, read
vars == <<phase, changed, entryIgnored, approved, authorizedDecision, read>>

Init == /\ phase = "waiting"
        /\ changed = FALSE
        /\ entryIgnored \in BOOLEAN
        /\ approved = FALSE
        /\ authorizedDecision = FALSE
        /\ read = FALSE

Change == /\ phase \in {"waiting", "approved"}
          /\ ~changed
          /\ changed' = TRUE
          /\ UNCHANGED <<phase, entryIgnored, approved, authorizedDecision, read>>

Approve == /\ phase = "waiting"
           /\ (~CheckEntryIgnore \/ ~entryIgnored)
           /\ phase' = "approved"
           /\ approved' = TRUE
           /\ authorizedDecision' = TRUE
           /\ UNCHANGED <<changed, entryIgnored, read>>

QueueReply == /\ phase = "waiting"
              /\ ~ProtectAsk
              /\ phase' = "approved"
              /\ approved' = TRUE
              /\ UNCHANGED <<changed, entryIgnored, authorizedDecision, read>>

Read == /\ phase = "approved"
        /\ phase' = "done"
        /\ read' = (~CheckRevision \/ ~changed)
        /\ UNCHANGED <<changed, entryIgnored, approved, authorizedDecision>>

Next == Change \/ Approve \/ QueueReply \/ Read
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"waiting", "approved", "done"}
          /\ changed \in BOOLEAN /\ entryIgnored \in BOOLEAN /\ approved \in BOOLEAN
          /\ authorizedDecision \in BOOLEAN /\ read \in BOOLEAN
NoEarlyRead == read => approved
NoChangedRead == read => ~changed
NoQueuedRead == read => authorizedDecision
NoIgnoredEntryRead == read => ~entryIgnored
====
