---- MODULE ZooGatewayDestination ----
\* Source: getTrustedZooGatewayBaseUrl accepts a saved profile URL.
\* Sink: getZooGatewayModels and ZooGatewayHandler send a token or prompt.
\* Failure: a token or prompt reaches a different origin or redirect target.
\* Invariant: every request has the configured gateway destination.
\* Expect: the base policy holds; omitted URL or redirect guard fails.
\* Review ratchet: PR #3000 initial review adds a redirect case; PR #2993
\* review adds completion-body redirect forwarding; candidate review adds
\* saved legacy URL compatibility (1 covered, 2 added). Equivalent includes
\* the exact old double-slash profile URL, which the runtime canonicalizes.
\* Model gap: URL parsing and HTTP transport are oracles; real-code tests replay them.
\* Cost: one bounded model and one redirect transport regression.
\* Result: base 16 states pass; FollowRedirect 13 states and NoProfileGuard
\* 15 states fail. Focused fetcher/provider tests pass. The model found no new defect.
\* Current-main merge: cached auth owns the session, and the handler serves
\* Zoo Gateway and Zoo Pass. This model covers the Gateway destination only;
\* Zoo Pass uses a fixed endpoint and is checked by real-code tests.

CONSTANT GuardProfile, BlockRedirect

VARIABLES profile, redirect, operation, sent, destination
vars == <<profile, redirect, operation, sent, destination>>

Init ==
    /\ profile \in {"trusted", "foreign", "equivalent"}
    /\ redirect \in {"none", "foreign"}
    /\ operation \in {"models", "completion"}
    /\ sent = FALSE
    /\ destination = "none"

Discover ==
    /\ ~sent
    /\ (~GuardProfile \/ profile \in {"trusted", "equivalent"})
    /\ (redirect = "none" \/ ~BlockRedirect)
    /\ sent' = TRUE
    /\ destination' = IF redirect = "foreign" THEN "foreign" ELSE
                      IF profile = "foreign" THEN "foreign" ELSE "trusted"
    /\ UNCHANGED <<profile, redirect, operation>>

Next == Discover
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ profile \in {"trusted", "foreign", "equivalent"}
    /\ redirect \in {"none", "foreign"}
    /\ operation \in {"models", "completion"}
    /\ sent \in BOOLEAN
    /\ destination \in {"none", "trusted", "foreign"}

TokenDestinationBound == sent => destination = "trusted"
====
