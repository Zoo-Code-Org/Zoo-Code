---- MODULE ZooGatewayDestination ----
\* Source: getTrustedZooGatewayBaseUrl accepts a saved profile URL.
\* Sink: getZooGatewayModels and ZooGatewayHandler send a session token.
\* Failure: a token reaches a different origin, path, or redirect target.
\* Invariant: every token request has the configured gateway destination.
\* Expect: the base policy holds; omitted URL or redirect guard fails.
\* Review ratchet: PR #3000 initial review adds a redirect case (1 added).
\* Model gap: URL parsing and HTTP transport are oracles; real-code tests replay them.
\* Cost: one bounded model and one redirect transport regression.
\* Result: base 8 states pass; FollowRedirect 7 states and NoProfileGuard
\* 8 states fail. Focused fetcher/provider tests pass. The model found no new defect.

CONSTANT GuardProfile, BlockRedirect

VARIABLES profile, redirect, sent, destination
vars == <<profile, redirect, sent, destination>>

Init ==
    /\ profile \in {"trusted", "foreign", "equivalent"}
    /\ redirect \in {"none", "foreign"}
    /\ sent = FALSE
    /\ destination = "none"

Discover ==
    /\ ~sent
    /\ (~GuardProfile \/ profile \in {"trusted", "equivalent"})
    /\ (redirect = "none" \/ ~BlockRedirect)
    /\ sent' = TRUE
    /\ destination' = IF redirect = "foreign" THEN "foreign" ELSE
                      IF profile = "foreign" THEN "foreign" ELSE "trusted"
    /\ UNCHANGED <<profile, redirect>>

Next == Discover
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ profile \in {"trusted", "foreign", "equivalent"}
    /\ redirect \in {"none", "foreign"}
    /\ sent \in BOOLEAN
    /\ destination \in {"none", "trusted", "foreign"}

TokenDestinationBound == sent => destination = "trusted"
====
