\* Models one transcript's rewind and ordinary save through HistoryWriteBarrier.
\* Expect a second deletion to read the last commit and an old save not to resurrect cut rows.
\* A failed write must preserve the visible and durable revisions.
\* Task.persistence.spec.ts controls the writes for both UI and API history.
\* TLC found 11 reachable states. Both fault variants violated VisibleChatIsCommitted.
\* Preparation time not measured. Each TLC run took under two seconds in the JVM.
\* PR #2742: covered 0, added 2 (publication and save order), gap 0.
---- MODULE TranscriptReplacement ----
EXTENDS Naturals

CONSTANTS PublishEarly, BypassEarlierSave
VARIABLES disk, screen, waiting, issued, result, olderSave
vars == <<disk, screen, waiting, issued, result, olderSave>>

Init ==
    /\ disk = 3
    /\ screen = 3
    /\ waiting = 0
    /\ issued = 0
    /\ result = "idle"
    /\ olderSave = TRUE

Start ==
    /\ waiting = 0
    /\ (~olderSave \/ BypassEarlierSave)
    /\ issued < 2
    /\ screen > 1
    /\ waiting' = screen - 1
    /\ issued' = issued + 1
    /\ screen' = IF PublishEarly THEN waiting' ELSE screen
    /\ result' = "pending"
    /\ UNCHANGED <<disk, olderSave>>

Finish(saved) ==
    /\ waiting > 0
    /\ result' = IF saved THEN "written" ELSE "failed"
    /\ disk' = IF saved THEN waiting ELSE disk
    /\ screen' = IF saved THEN waiting ELSE screen
    /\ waiting' = 0
    /\ UNCHANGED <<issued, olderSave>>

FinishOlderSave ==
    /\ olderSave
    /\ olderSave' = FALSE
    /\ disk' = 3
    /\ UNCHANGED <<screen, waiting, issued, result>>

Next == Start \/ FinishOlderSave \/ (\E saved \in BOOLEAN : Finish(saved))
Spec == Init /\ [][Next]_vars

VisibleChatIsCommitted == screen = disk
====
