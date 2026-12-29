---- MODULE EvalPerformanceAttempts ----
\* Source: condensation start events. Sink: createAccountant attempt counts.
\* Failure: repeated start events increase the number of attempts.
\* Invariant: UniqueAttempts. Expect: removing deduplication counts a replay twice.
\* PR #3066 review 6384520918 linked-issue check: added task-scoped start observations.
\* Other task events are an oracle excluded by the existing runner task filter.
\* Result: base passes in 9 states. NoDeduplicate fails in 4 states; the real-code replay passes.
\* Cost: one model and two configs. Time was not measured. Review ratchet: 0 covered, 1 added, 0 gap.
EXTENDS Naturals, FiniteSets
CONSTANT Deduplicate
VARIABLES seen, count, deliveries
vars == <<seen, count, deliveries>>
Init == /\ seen = {} /\ count = 0 /\ deliveries = 0
Receive == /\ deliveries < 3
           /\ \E id \in {1, 2}:
                /\ seen' = seen \cup {id}
                /\ count' = count + IF Deduplicate /\ id \in seen THEN 0 ELSE 1
           /\ deliveries' = deliveries + 1
Spec == Init /\ [][Receive]_vars
UniqueAttempts == count = Cardinality(seen)
====
