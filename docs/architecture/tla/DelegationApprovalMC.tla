---- MODULE DelegationApprovalMC ----
\* Model-checking settings for DelegationApproval. check.sh runs every
\* DelegationApproval config against this module.
EXTENDS DelegationApproval

\* Sabotage 1: the unfixed code. Subtasks alone approve any delegation.
UngatedDecision(sub, sw, cur, tgt) ==
    IF sub THEN "approve" ELSE "ask"

\* Sabotage 2: over-blocking. Every delegation needs both settings.
OverBlockingDecision(sub, sw, cur, tgt) ==
    IF sub /\ sw THEN "approve" ELSE "ask"

====
