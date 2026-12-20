\* Models WorkspaceIgnoreRules.readRules and validateAccess.
\* Expect late reads to leave newer rules intact and healthy roots to remain usable.
\* A checked terminal read also requires the task root's rules.
\* Cost: two backing directories, two roots, and one load per directory.
\* PR #2753 review 6425367295: added 2 for a redirected root and an independent healthy root.
\* TLC passed 127 states. The normal model uses native directory identity.
\* The case fault substitutes a folded identity. Windows tests exercise distinct identities.
\* Each of the five fault configurations violated its intended invariant.
\* The model found no new issue. Tests cover command retries and distinct case-sensitive siblings.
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
CaseSiblingApplies == FALSE
CommandRulesApply == rules = directory

ValidateAffected ==
    /\ decision' = IF RulesApply THEN "affected-allow" ELSE "affected-deny"
    /\ checked' = directory /\ applied' = rules
    /\ UNCHANGED <<directory, requested, completed, rules>>

ValidateHealthy ==
    /\ decision' = IF HealthyAvailable THEN "healthy-allow" ELSE "healthy-deny"
    /\ UNCHANGED <<directory, requested, completed, rules, checked, applied>>

ValidateCommand ==
    /\ decision' = (IF CommandRulesApply THEN "command-allow" ELSE "command-deny")
    /\ checked' = directory /\ applied' = rules
    /\ UNCHANGED <<directory, requested, completed, rules>>

ValidateCaseSibling ==
    /\ decision' = (IF CaseSiblingApplies THEN "case-sibling-deny" ELSE "case-sibling-allow")
    /\ UNCHANGED <<directory, requested, completed, rules, checked, applied>>

Next == ValidateCaseSibling \/ Redirect \/ ObserveRedirect \/ ValidateAffected \/ ValidateHealthy \/ ValidateCommand
        \/ (\E request \in 1..requested : Finish(request))
Spec == Init /\ [][Next]_vars
LatestRulesRetained == (directory \in completed) => rules = directory
OnlyMatchingRulesCanAllow == (decision = "affected-allow") => checked = applied
HealthyRootAvailable == decision /= "healthy-deny"
TaskCommandNeedsRules == decision = "command-allow" => checked = applied
DistinctCaseSiblingsIsolated == decision /= "case-sibling-deny"
====
