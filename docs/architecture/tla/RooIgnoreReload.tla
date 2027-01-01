---------------------------- MODULE RooIgnoreReload ----------------------------
\* Source: RooIgnoreController.loadRooIgnore handles watcher reload.
\* Sink: validateAccess reads active ignore content and rules.
\* Failure: broken link or read error clears a prior deny rule.
\* Invariant: a failed reload retains both active content and rules.
\* Expected: atomic reload passes; reset and broken-link faults fail.
\* Cost: safe 13 states, broken-link fault 8, reset fault 6.
\* Findings: #2999 CodeRabbit inline 5043277963,
\* 0 covered, 2 added, 1 gap (first-load readiness is an oracle).
\* RooIgnoreReloadOrder models overlapping watcher reloads.

CONSTANT ResetBeforeRead, BrokenAsAbsent
VARIABLES phase, entry, readResult, content, rules
vars == <<phase, entry, readResult, content, rules>>

Init == /\ phase = "start"
        /\ entry = "unknown"
        /\ readResult = "none"
        /\ content = "old"
        /\ rules = "old"

Inspect == /\ phase = "start"
           /\ entry' \in {"absent", "regular", "broken"}
           /\ phase' = "inspected"
           /\ UNCHANGED <<readResult, content, rules>>

StartRead == /\ phase = "inspected" /\ entry # "absent"
             /\ phase' = "reading"
             /\ rules' = IF ResetBeforeRead THEN "empty" ELSE rules
             /\ UNCHANGED <<entry, readResult, content>>

FinishRead == /\ phase = "reading"
              /\ readResult' \in IF entry = "broken" THEN {"failed"} ELSE {"new", "failed"}
              /\ phase' = "readDone"
              /\ UNCHANGED <<entry, content, rules>>

Publish == /\ phase = "readDone"
           /\ content' = IF readResult = "new" THEN "new" ELSE content
           /\ rules' = IF readResult = "new" THEN "new" ELSE rules
           /\ phase' = "complete"
           /\ UNCHANGED <<entry, readResult>>

ClearAbsent == /\ phase = "inspected"
               /\ (entry = "absent" \/ (BrokenAsAbsent /\ entry = "broken"))
               /\ content' = "empty"
               /\ rules' = "empty"
               /\ phase' = "complete"
               /\ UNCHANGED <<entry, readResult>>

Next == Inspect \/ StartRead \/ FinishRead \/ Publish \/ ClearAbsent
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"start", "inspected", "reading", "readDone", "complete"}
          /\ entry \in {"unknown", "absent", "regular", "broken"}
          /\ readResult \in {"none", "new", "failed"}
          /\ content \in {"old", "new", "empty"}
          /\ rules \in {"old", "new", "empty"}

AtomicPair == content = rules
RetainOnFailure == (phase = "complete" /\ entry # "absent" /\ readResult # "new") => content = "old"
ClearOnlyAbsent == (phase = "complete" /\ content = "empty") => entry = "absent"
===============================================================================
