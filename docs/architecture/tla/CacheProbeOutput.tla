---- MODULE CacheProbeOutput ----
EXTENDS Integers
\* Source: Turbo dry-run stdout. Sink: turboGraph parses the complete graph.
\* Failure: a valid graph above the default 1 MiB limit is truncated.
\* Expected: the 16 MiB policy accepts a 2 MiB graph; DefaultBuffer fails.
\* Child success and JSON validity are oracles. No cache protocol is modeled.
\* Replay: verify-cache-probe runs a real 2 MiB child through turboGraph.
\* Cost: one finite observation, no stored counter or new runtime state.
\* Result: base passes in 12 states; DefaultBuffer fails in 10 states.
\* The real 2 MiB replay fails before the fix and passes after it.
\* This checks the known failure; the model found no new defect.
CONSTANT BufferMiB
VARIABLES sizeMiB, childOK, result
vars == <<sizeMiB, childOK, result>>
Init == /\ sizeMiB \in {1, 2, 17}
        /\ childOK \in BOOLEAN
        /\ result = "pending"
Read == /\ result = "pending"
        /\ result' = IF childOK /\ sizeMiB <= BufferMiB THEN "parsed" ELSE "rejected"
        /\ UNCHANGED <<sizeMiB, childOK>>
Next == Read
Spec == Init /\ [][Next]_vars
CompleteGraph == result # "pending" /\ childOK /\ sizeMiB <= 16 => result = "parsed"
BoundedOutput == sizeMiB > 16 => result # "parsed"
FailedChildRejected == ~childOK => result # "parsed"
====
