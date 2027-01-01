---- MODULE RooIgnoreReload ----
\* Source: RooIgnoreController.loadRooIgnore receives watcher events.
\* Sink: RooIgnoreController.validateAccess reads active ignore rules.
\* Failure: a reload clears rules or an old read replaces newer rules.
\* Invariants: rules stay during a read; the last successful read wins.
\* Expect: safe mode passes; each fault violates its invariant.
\* Model: file reads are oracles; this does not model the ignore parser.
\* Review: CodeRabbit 6501135991 failure is in RooIgnoreInitialLoad.
\* Result: safe 7 states pass; both fault configs fail as expected.
\* Cost: about 15 agent minutes for model, replay, and focused checks.
\* Findings: old rules were empty during reload in the unfixed code.
\* Gate: direct TLC 2.19 and focused unit tests pass.
EXTENDS Naturals
CONSTANTS ClearDuringLoad, AcceptStaleCompletion
VARIABLES active, generation, oldPending, newPending, newCompleted
vars == <<active, generation, oldPending, newPending, newCompleted>>
Init == /\ active = "original"
        /\ generation = 0
        /\ oldPending = FALSE
        /\ newPending = FALSE
        /\ newCompleted = FALSE
StartOld == /\ generation = 0
            /\ generation' = 1
            /\ oldPending' = TRUE
            /\ active' = IF ClearDuringLoad THEN "empty" ELSE active
            /\ UNCHANGED <<newPending, newCompleted>>
StartNew == /\ generation = 1
            /\ generation' = 2
            /\ newPending' = TRUE
            /\ active' = IF ClearDuringLoad THEN "empty" ELSE active
            /\ UNCHANGED <<oldPending, newCompleted>>
FinishOld == /\ oldPending
             /\ oldPending' = FALSE
             /\ active' = IF ~newCompleted \/ AcceptStaleCompletion THEN "old" ELSE active
             /\ UNCHANGED <<generation, newPending, newCompleted>>
FinishNew == /\ newPending
             /\ newPending' = FALSE
             /\ newCompleted' = TRUE
             /\ active' = "new"
             /\ UNCHANGED <<generation, oldPending>>
Next == StartOld \/ StartNew \/ FinishOld \/ FinishNew
Spec == Init /\ [][Next]_vars
KeepRulesDuringRead == (oldPending /\ ~newCompleted /\ active = "empty") = FALSE
NewestRulesWin == newCompleted => active = "new"
====
