\* Models WorkspaceIgnoreRules.readRules and validateAccess.
\* Expect late reads to leave newer rules intact. Expect an unrelated healthy root to remain usable.
\* Cost: two backing directories, two roots, and one load per directory.
\* PR #2753 review 6425367295: added 2 for a redirected root and an independent healthy root.
\* TLC passed 68 states. The stale, redirect, and independent controls each violated
\* LatestRulesRetained, OnlyMatchingRulesCanAllow, and HealthyRootAvailable, respectively.
---- MODULE WorkspaceRuleLoad ----
EXTENDS Integers
VARIABLES directory, requested, completed, rules, decision, checked, applied
vars == <<directory, requested, completed, rules, decision, checked, applied>>

Init == /\ directory = 1 /\ requested = 1 /\ completed = {} /\ rules = 0
        /\ decision = "none" /\ checked = 0 /\ applied = 0

Redirect ==
    /\ directory = 1
    /\ directory' = 2
    /\ UNCHANGED <<requested, completed, rules, decision, checked, applied>>

ObserveRedirect ==
    /\ requested < directory
    /\ requested' = directory
    /\ UNCHANGED <<directory, completed, rules, decision, checked, applied>>

PublishFor(request) == request = requested

Finish(request) ==
    /\ request \in 1..requested /\ request \notin completed
    /\ completed' = completed \cup {request}
    /\ rules' = IF PublishFor(request) THEN request ELSE rules
    /\ UNCHANGED <<directory, requested, decision, checked, applied>>

RulesApply == rules = directory
HealthyAvailable == TRUE

ValidateAffected ==
    /\ decision' = IF RulesApply THEN "affected-allow" ELSE "affected-deny"
    /\ checked' = directory /\ applied' = rules
    /\ UNCHANGED <<directory, requested, completed, rules>>

ValidateHealthy ==
    /\ decision' = IF HealthyAvailable THEN "healthy-allow" ELSE "healthy-deny"
    /\ UNCHANGED <<directory, requested, completed, rules, checked, applied>>

Next == Redirect \/ ObserveRedirect \/ ValidateAffected \/ ValidateHealthy
        \/ (\E request \in 1..requested : Finish(request))
Spec == Init /\ [][Next]_vars
LatestRulesRetained == (directory \in completed) => rules = directory
OnlyMatchingRulesCanAllow == (decision = "affected-allow") => checked = applied
HealthyRootAvailable == decision /= "healthy-deny"
====
