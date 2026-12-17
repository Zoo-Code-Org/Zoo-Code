\* Models RooIgnoreController.initialize and reload supersession.
\* Expect readiness to wait for the newest read. Expect late results to leave newer rules intact.
\* Cost: two read requests. Preparation time was not measured.
\* TLC checked ten states. The stale config violated the readiness invariant.
\* PR #2753 r4968578732: added 1 for replacement requests. Tests replay both completion orders.
\* Covered 0. Gap 1 for prompt text, which is checked at the prompt boundary in tests.
\* PR #2753 review 6400944930: moved fault overrides into the MC module.
---- MODULE WorkspaceRuleLoad ----
EXTENDS Integers
VARIABLES newest, completed, rules, ready
vars == <<newest, completed, rules, ready>>

Init == /\ newest = 1 /\ completed = {} /\ rules = 0 /\ ready = FALSE

Reload ==
    /\ newest = 1 /\ ~ready
    /\ newest' = 2
    /\ UNCHANGED <<completed, rules, ready>>

Finish(request) ==
    /\ request \in 1..newest /\ request \notin completed
    /\ completed' = completed \cup {request}
    /\ rules' = IF request = newest THEN request ELSE rules
    /\ UNCHANGED <<newest, ready>>

LatestReadFinished == newest \in completed

Ready ==
    /\ ~ready
    /\ LatestReadFinished
    /\ ready' = TRUE
    /\ UNCHANGED <<newest, completed, rules>>

Next == Reload \/ Ready \/ (\E request \in 1..newest : Finish(request))
Spec == Init /\ [][Next]_vars
ReadyUsesLatestRules == ready => rules = newest
====
