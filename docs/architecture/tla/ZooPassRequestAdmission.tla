---- MODULE ZooPassRequestAdmission ----
EXTENDS FiniteSets, Naturals

\* Source: ZooGatewayHandler.createMessage and ZooGatewayHandler.completePrompt.
\* Sink: the Zoo Pass chat completions HTTP request.
\* Failure: a title request and a task request occupy one account slot at the same time.
\* Invariant: at most one Zoo Pass request in the host reaches HTTP before release.
\* Expectation: independent admission admits both requests before either one finishes.
\* Result: 54 base states. Independent admission failed at 34. Stale admission failed at 14.
\* Cost: one TLC worker, three configs, about two seconds for the gate.
\* Replay: bypassing the slot failed both HTTP tests on overlapping requests.
\* With the slot, title, main, and auto-condense requests passed in the HTTP tests.
\* Provider tests cover cancelling a waiter and releasing a stopped stream.
\* Review #3212: a waiter whose session changed must not reach HTTP.
\* Expectation: the stale-session fault admits a waiter after a session change.
\* Review #3212: a stalled task drain must release the request slot after its deadline.
\* The model treats a drain timeout as Finish. The task test checks the deadline.
\* Review #3212: manual condense retains cancellation while it waits for the slot.
\* The production regression checks separate task and manual-condense controllers.
\* Other hosts and clients are outside this model.
\* Three callers represent main, auto-condense, and title requests in one extension host.
\* Finish covers success, failure, and cancellation after HTTP start.

CONSTANTS Coordinate, CheckSession
Requests == {"main", "condense", "title"}
VARIABLES waiting, active, stale, sentStale

Init == waiting = {} /\ active = {} /\ stale = {} /\ sentStale = FALSE

Queue(request) ==
    /\ request \notin waiting \cup active
    /\ waiting' = waiting \cup {request}
    /\ UNCHANGED <<active, stale, sentStale>>

ChangeSession ==
    /\ stale' = waiting
    /\ UNCHANGED <<waiting, active, sentStale>>

Start(request) ==
    /\ request \in waiting
    /\ (~Coordinate \/ active = {})
    /\ waiting' = waiting \ {request}
    /\ (~CheckSession \/ request \notin stale)
    /\ active' = active \cup {request}
    /\ stale' = stale \ {request}
    /\ sentStale' = (sentStale \/ request \in stale)

CancelWaiting(request) ==
    /\ request \in waiting
    /\ waiting' = waiting \ {request}
    /\ stale' = stale \ {request}
    /\ UNCHANGED <<active, sentStale>>

Finish(request) ==
    /\ request \in active
    /\ active' = active \ {request}
    /\ UNCHANGED <<waiting, stale, sentStale>>

Next ==
    ChangeSession \/ \E request \in Requests:
        Queue(request) \/ Start(request) \/ CancelWaiting(request) \/ Finish(request)

OneActiveRequest == Cardinality(active) <= 1
CurrentSessionOnly == ~sentStale
====
