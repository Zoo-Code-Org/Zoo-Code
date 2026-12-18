\* Models FileWatcher.triggerBatchProcessing and batch retirement during rule recovery.
\* Expect the watcher to hold the event until rules are ready. Retired batches cannot report completion.
\* Cost: one event, one pending batch and one restart. Preparation time was not measured.
\* TLC checked ten states. Both fault configs violated the expected invariants.
\* PR #2753 review 6402568562: added checks for early dispatch and retired completion.
---- MODULE WorkspaceRuleReplay ----
VARIABLES ready, queued, owner, batch, published, early
vars == <<ready, queued, owner, batch, published, early>>

Init ==
    /\ ready = FALSE /\ queued = TRUE
    /\ owner = "first" /\ batch = "none" /\ published = "none" /\ early = FALSE

RulesRecovered ==
    /\ ~ready /\ ready' = TRUE
    /\ UNCHANGED <<queued, owner, batch, published, early>>

MayDispatch == ready
Dispatch ==
    /\ queued /\ batch = "none" /\ MayDispatch
    /\ queued' = FALSE /\ batch' = owner /\ early' = ~ready
    /\ UNCHANGED <<ready, owner, published>>

Restart ==
    /\ owner = "first" /\ owner' = "second" /\ published' = "none"
    /\ UNCHANGED <<ready, queued, batch, early>>

MayPublish == batch = owner
Finish ==
    /\ batch # "none" /\ batch' = "none"
    /\ published' = IF MayPublish THEN batch ELSE published
    /\ UNCHANGED <<ready, queued, owner, early>>

Next == RulesRecovered \/ Dispatch \/ Restart \/ Finish
Spec == Init /\ [][Next]_vars

RulesBeforeDispatch == ~early
OnlyCurrentBatchReports == published \in {"none", owner}
====
