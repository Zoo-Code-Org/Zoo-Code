\* Models RooIgnoreController.initialize and Task.userInputContent.
\* Expect readiness to wait for the newest read. Expect late results to leave newer rules intact.
\* Cost: two read requests. Preparation time was not measured.
\* TLC passed 23 states. The stale control violated ReadyUsesLatestRules.
\* The cancellation control violated CancelledPromptDoesNotExpand.
\* PR #2753 r4968578732: added 1 for replacement requests. Tests replay both completion orders.
\* Covered 0. Gap 1 for prompt text, which is checked at the prompt boundary in tests.
\* PR #2753 review 6400944930: moved fault overrides into the MC module.
\* PR #2753 review of edea8bc6c: added 1 for cancellation before mention expansion.
---- MODULE WorkspaceRuleLoad ----
EXTENDS Integers
VARIABLES newest, completed, rules, ready, cancelled, expanded
vars == <<newest, completed, rules, ready, cancelled, expanded>>

Init == /\ newest = 1 /\ completed = {} /\ rules = 0 /\ ready = FALSE
        /\ cancelled = FALSE /\ expanded = FALSE

Reload ==
    /\ newest = 1 /\ ~ready
    /\ newest' = 2
    /\ UNCHANGED <<completed, rules, ready, cancelled, expanded>>

Finish(request) ==
    /\ request \in 1..newest /\ request \notin completed
    /\ completed' = completed \cup {request}
    /\ rules' = IF request = newest THEN request ELSE rules
    /\ UNCHANGED <<newest, ready, cancelled, expanded>>

LatestReadFinished == newest \in completed

Ready ==
    /\ ~ready
    /\ LatestReadFinished
    /\ ready' = TRUE
    /\ UNCHANGED <<newest, completed, rules, cancelled, expanded>>

Cancel ==
    /\ ~cancelled /\ ~expanded
    /\ cancelled' = TRUE
    /\ UNCHANGED <<newest, completed, rules, ready, expanded>>

MayExpand == ready /\ ~cancelled

Expand ==
    /\ ~expanded /\ MayExpand
    /\ expanded' = TRUE
    /\ UNCHANGED <<newest, completed, rules, ready, cancelled>>

Next == Reload \/ Ready \/ Cancel \/ Expand \/ (\E request \in 1..newest : Finish(request))
Spec == Init /\ [][Next]_vars
ReadyUsesLatestRules == ready => rules = newest
CancelledPromptDoesNotExpand == cancelled => ~expanded
====
