---- MODULE CliInputEdgeNavigationMC ----
\* Model-checking settings and sabotage dispatch rules for CliInputEdgeNavigation.
EXTENDS CliInputEdgeNavigation

\* Sabotage: the unfixed code. An edge arrow recalls history with no modifier.
DispatchUnfixed(arw, ln, hasMeta) == IF IsEdge(arw, ln) THEN "recall" ELSE "move"

\* Sabotage: the dispatch ignores the cursor line, so every arrow recalls.
DispatchEdgeEverywhere(arw, ln, hasMeta) == "recall"

\* Sabotage (PR 2847 round 1): a dispatch regression recalls history only
\* for a modified interior arrow; every other key keeps the fixed behavior.
DispatchModifiedInterior(arw, ln, hasMeta) ==
    IF ~IsEdge(arw, ln) /\ hasMeta THEN "recall"
    ELSE DispatchRule(arw, ln, hasMeta)

====
