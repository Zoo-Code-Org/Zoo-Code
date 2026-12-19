\* Models FileWatcher.triggerBatchProcessing and batch retirement during rule recovery.
\* Expect the watcher to hold the event until rules are ready. Retired batches cannot report completion.
\* Cost: one event, one pending batch and one restart. Preparation time was not measured.
\* PR #2753 review 6402568562: checks for early dispatch and retired completion.
\* PR #2753 review 6418049907: preserve queued work when the watcher is replaced.
\* TLC reached ten distinct states. The three fault configs failed their invariants.
---- MODULE WorkspaceRuleReplay ----
VARIABLES ready, queued, owner, batch, published, early, lost
vars == <<ready, queued, owner, batch, published, early, lost>>

Init ==
    /\ ready = FALSE /\ queued = TRUE
    /\ owner = "first" /\ batch = "none" /\ published = "none" /\ early = FALSE /\ lost = FALSE

RulesRecovered ==
    /\ ~ready /\ ready' = TRUE
    /\ UNCHANGED <<queued, owner, batch, published, early, lost>>

MayDispatch == ready
Dispatch ==
    /\ queued /\ batch = "none" /\ MayDispatch
    /\ queued' = FALSE /\ batch' = owner /\ early' = ~ready
    /\ UNCHANGED <<ready, owner, published, lost>>

RestoreQueued == TRUE
Restart ==
    /\ owner = "first" /\ owner' = "second" /\ published' = "none"
    /\ queued' = (queued /\ RestoreQueued)
    /\ lost' = (queued /\ ~RestoreQueued)
    /\ UNCHANGED <<ready, batch, early>>

MayPublish == batch = owner
Finish ==
    /\ batch # "none" /\ batch' = "none"
    /\ published' = IF MayPublish THEN batch ELSE published
    /\ UNCHANGED <<ready, queued, owner, early, lost>>

Next == RulesRecovered \/ Dispatch \/ Restart \/ Finish
Spec == Init /\ [][Next]_vars

RulesBeforeDispatch == ~early
OnlyCurrentBatchReports == published \in {"none", owner}
DeferredSurvivesRestart == ~lost
====
