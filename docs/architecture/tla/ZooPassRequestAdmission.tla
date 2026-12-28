---- MODULE ZooPassRequestAdmission ----
EXTENDS FiniteSets, Naturals

\* Source: ZooGatewayHandler.createMessage and ZooGatewayHandler.completePrompt.
\* Sink: the Zoo Pass chat completions HTTP request.
\* Failure: a title request and a task request occupy one account slot at the same time.
\* Invariant: at most one request for the modeled account reaches HTTP before release.
\* Expectation: independent admission admits both requests before either one finishes.
\* Result: coordinated admission passed 20 states. Independent admission failed after 18 states.
\* Replay: bypassing the slot failed both HTTP tests on overlapping requests.
\* With the slot, title, main, and auto-condense requests passed in the HTTP tests.
\* Provider tests cover cancelling a waiter and releasing a stopped stream.
\* This model does not cover account identity, other clients, or the reported crash.
\* One account and three callers represent main, auto-condense, and title requests.
\* Finish covers success, failure, and cancellation after HTTP start.

CONSTANT Coordinate
Requests == {"main", "condense", "title"}
VARIABLES waiting, active

Init == waiting = {} /\ active = {}

Queue(request) ==
    /\ request \notin waiting \cup active
    /\ waiting' = waiting \cup {request}
    /\ UNCHANGED active

Start(request) ==
    /\ request \in waiting
    /\ (~Coordinate \/ active = {})
    /\ waiting' = waiting \ {request}
    /\ active' = active \cup {request}

CancelWaiting(request) ==
    /\ request \in waiting
    /\ waiting' = waiting \ {request}
    /\ UNCHANGED active

Finish(request) ==
    /\ request \in active
    /\ active' = active \ {request}
    /\ UNCHANGED waiting

Next ==
    \E request \in Requests:
        Queue(request) \/ Start(request) \/ CancelWaiting(request) \/ Finish(request)

OneActiveRequest == Cardinality(active) <= 1
====
