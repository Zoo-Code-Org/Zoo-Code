\* Models FileChangesPanel final content requests, responses, and task switches.
\* Expect a superseded reply to leave the current request and its snapshot intact.
\* Cost: two task visits with one distinct request per visit.
\* TLC passed 12 states. The path-only control violated CurrentSnapshot.
---- MODULE FileDiffReply ----
EXTENDS Integers
VARIABLES visit, requested, pending, cached, received
vars == <<visit, requested, pending, cached, received>>
Init == /\ visit = 1 /\ requested = {} /\ pending = 0 /\ cached = 0 /\ received = {}
Request == /\ visit \notin requested /\ requested' = requested \cup {visit}
           /\ pending' = visit /\ UNCHANGED <<visit, cached, received>>
Switch == /\ visit = 1 /\ visit' = 2 /\ pending' = 0 /\ cached' = 0
          /\ UNCHANGED <<requested, received>>
CanDeliver(id) == pending = id
Reply(id) == /\ id \in requested \ received /\ received' = received \cup {id}
             /\ cached' = IF CanDeliver(id) THEN id ELSE cached
             /\ pending' = IF CanDeliver(id) THEN 0 ELSE pending
             /\ UNCHANGED <<visit, requested>>
Next == Request \/ Switch \/ (\E id \in {1, 2} : Reply(id))
Spec == Init /\ [][Next]_vars
CurrentSnapshot == cached = 0 \/ cached = visit
====
