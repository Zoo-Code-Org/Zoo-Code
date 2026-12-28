---- MODULE ZooGatewayDestination ----
\* Source: getConfiguredZooServiceBaseUrl selects the configured server.
\* Sink: getZooGatewayModels and ZooGatewayHandler send a token or prompt.
\* Failure: a token or prompt reaches a different origin or redirect target.
\* Invariant: every request has the configured gateway destination.
\* Expect: the base policy holds; redirect and Pass-path faults fail.
\* Review ratchet: PR #3000 initial review adds a redirect case; PR #2993
\* review adds completion-body redirect forwarding; candidate review adds
\* saved legacy URL compatibility (1 covered, 2 added). The active schema
\* now removes this URL. Real-code tests check that an old value is ignored.
\* Model gap: URL parsing and HTTP transport are oracles; real-code tests replay them.
\* Cost: one bounded model and one redirect transport regression.
\* Result before removal: base 32 states pass; FollowRedirect 25 and
\* NoProfileGuard 29 states fail; NoPassPath fails. The model found the
\* known Pass discovery omission in the merged candidate.
\* Current-main merge: cached auth owns the session, and the handler serves
\* Zoo Gateway and Zoo Pass. Review adds Pass discovery availability (one added).
\* Retry classification is outside this destination model.
\* Simplification: profile URL and its guard are removed from the runtime.
\* Result after removal: base 12 distinct states pass; FollowRedirect
\* fails TokenDestinationBound; NoPassPath fails PassDiscoveryAvailable.

CONSTANT BlockRedirect, AcceptPassPath

VARIABLES redirect, operation, service, sent, destination
vars == <<redirect, operation, service, sent, destination>>

Init ==
    /\ redirect \in {"none", "foreign"}
    /\ operation \in {"models", "completion"}
    /\ service \in {"gateway", "pass"}
    /\ sent = FALSE
    /\ destination = "none"

Discover ==
    /\ ~sent
    /\ (service = "gateway" \/ AcceptPassPath)
    /\ (redirect = "none" \/ ~BlockRedirect)
    /\ sent' = TRUE
    /\ destination' = IF redirect = "foreign" THEN "foreign" ELSE
                      "trusted"
    /\ UNCHANGED <<redirect, operation, service>>

Next == Discover
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ redirect \in {"none", "foreign"}
    /\ operation \in {"models", "completion"}
    /\ service \in {"gateway", "pass"}
    /\ sent \in BOOLEAN
    /\ destination \in {"none", "trusted", "foreign"}

TokenDestinationBound == sent => destination = "trusted"
PassDiscoveryAvailable ==
    (service = "pass" /\ operation = "models" /\ redirect = "none" /\ ~sent)
    => ENABLED Discover
====
