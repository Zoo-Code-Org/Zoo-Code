--------------------------- MODULE RooIgnoreReloadOrder ---------------------------
\* Source: watcher events enqueue two active .rooignore reloads.
\* Sink: validateAccess reads the last published rule set.
\* Failure: an older permissive read publishes after a newer deny read.
\* Invariant: once the newer reload publishes, older rules cannot return.
\* Expected: queued reads pass; overlapping-read fault fails.
\* Cost: safe 7 states; overlapping fault 10 states.
\* Findings: #2999 Claude Medium, 0 covered, 1 added,
\* 1 gap (Task first-load readiness is not modeled).

CONSTANT AllowOverlap
VARIABLES first, second, active
vars == <<first, second, active>>

Init == /\ first = "queued"
        /\ second = "absent"
        /\ active = "old"

StartFirst == /\ first = "queued"
              /\ first' = "reading"
              /\ UNCHANGED <<second, active>>

QueueSecond == /\ first = "reading"
               /\ second = "absent"
               /\ second' = "queued"
               /\ UNCHANGED <<first, active>>

StartSecond == /\ second = "queued"
               /\ (AllowOverlap \/ first = "done")
               /\ second' = "reading"
               /\ UNCHANGED <<first, active>>

FinishFirst == /\ first = "reading"
                /\ first' = "done"
                /\ active' = "old"
                /\ UNCHANGED second

FinishSecond == /\ second = "reading"
                 /\ second' = "done"
                 /\ active' = "new"
                 /\ UNCHANGED first

Next == StartFirst \/ QueueSecond \/ StartSecond \/ FinishFirst \/ FinishSecond
Spec == Init /\ [][Next]_vars

TypeOK == /\ first \in {"queued", "reading", "done"}
          /\ second \in {"absent", "queued", "reading", "done"}
          /\ active \in {"old", "new"}

NoOldAfterNew == (second = "done") => active = "new"
===============================================================================
