--------------------------- MODULE RooIgnoreReloadOrder ---------------------------
\* Source: watcher events start two active .rooignore reloads.
\* Sink: validateAccess reads the last published rule set.
\* Failure: a stalled read blocks a later deny rule, a late read overwrites it, or a failed newer read drops a valid older result.
\* Invariants: later reads can start, and the newest successful read stays active.
\* Expected: stalled-queue, late-overwrite, and drop-on-start faults fail.
\* Cost: safe 11 states; stalled-queue fault 3; late-overwrite fault 12; drop-on-start fault 6.
\* Findings: #2999 CodeRabbit Major and Claude Medium, 2 added; first-load readiness is a gap.

CONSTANTS BlockSecond, PublishStale, DropOnStart
VARIABLES first, second, active
vars == <<first, second, active>>

Init == /\ first = "queued"
        /\ second = "absent"
        /\ active = "prior"

StartFirst == /\ first = "queued"
              /\ first' = "reading"
              /\ UNCHANGED <<second, active>>

QueueSecond == /\ first = "reading"
               /\ second = "absent"
               /\ second' = "queued"
               /\ UNCHANGED <<first, active>>

CanStartSecond == ~BlockSecond \/ first = "done"

StartSecond == /\ second = "queued"
               /\ CanStartSecond
               /\ second' = "reading"
               /\ UNCHANGED <<first, active>>

FinishFirst == /\ first = "reading"
               /\ first' = "done"
               /\ active' = IF second = "done" /\ ~PublishStale THEN active
                             ELSE IF second # "absent" /\ DropOnStart THEN active
                             ELSE "old"
               /\ UNCHANGED second

FinishSecond == /\ second = "reading"
                /\ second' = "done"
                /\ active' = "new"
                /\ UNCHANGED first

FailSecond == /\ second = "reading"
              /\ second' = "failed"
              /\ UNCHANGED <<first, active>>

Next == StartFirst \/ QueueSecond \/ StartSecond \/ FinishFirst \/ FinishSecond \/ FailSecond
Spec == Init /\ [][Next]_vars

TypeOK == /\ first \in {"queued", "reading", "done"}
          /\ second \in {"absent", "queued", "reading", "done", "failed"}
          /\ active \in {"prior", "old", "new"}

LaterReadCanStart == (second = "queued") => CanStartSecond
NoOldAfterNew == (second = "done") => active = "new"
FirstSuccessPublished == (first = "done" /\ second # "done") => active = "old"
===============================================================================
