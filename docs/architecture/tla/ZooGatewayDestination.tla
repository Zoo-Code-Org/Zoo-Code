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
\* Result: base 32 states pass; FollowRedirect 25 and NoProfileGuard 29
\* states fail; NoPassPath fails in its initial state. The model found the
\* known Pass discovery omission in the merged candidate.
\* Current-main merge: cached auth owns the session, and the handler serves
\* Zoo Gateway and Zoo Pass. Review adds Pass discovery availability (one added).
\* Retry classification is a gap here; a real-code test checks its error type.

CONSTANT GuardProfile, BlockRedirect, AcceptPassPath

VARIABLES profile, redirect, operation, service, sent, destination
vars == <<profile, redirect, operation, service, sent, destination>>

Init ==
    /\ profile \in {"trusted", "foreign", "equivalent"}
    /\ redirect \in {"none", "foreign"}
    /\ operation \in {"models", "completion"}
    /\ service \in {"gateway", "pass"}
    /\ sent = FALSE
    /\ destination = "none"

Discover ==
    /\ ~sent
    /\ (~GuardProfile \/ profile \in {"trusted", "equivalent"})
    /\ (service = "gateway" \/ AcceptPassPath)
    /\ (redirect = "none" \/ ~BlockRedirect)
    /\ sent' = TRUE
    /\ destination' = IF redirect = "foreign" THEN "foreign" ELSE
                      IF profile = "foreign" THEN "foreign" ELSE "trusted"
    /\ UNCHANGED <<profile, redirect, operation, service>>

Next == Discover
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ profile \in {"trusted", "foreign", "equivalent"}
    /\ redirect \in {"none", "foreign"}
    /\ operation \in {"models", "completion"}
    /\ service \in {"gateway", "pass"}
    /\ sent \in BOOLEAN
    /\ destination \in {"none", "trusted", "foreign"}

TokenDestinationBound == sent => destination = "trusted"
PassDiscoveryAvailable ==
    (service = "pass" /\ operation = "models" /\ profile = "trusted" /\ redirect = "none" /\ ~sent)
    => ENABLED Discover
====
