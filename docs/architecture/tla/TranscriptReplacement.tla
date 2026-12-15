\* Models MessageManager.rewindToTimestamp and Task.overwriteClineMessages.
\* Expect a second deletion to read the last committed chat.
\* A failed write must leave the visible chat and disk chat equal.
\* TLC explored ten states. Publishing early violated VisibleChatIsCommitted.
\* Preparation time not measured. TLC checked each config in under two seconds.
\* PR #2742: covered 0, added 1 (publication), gap 0.
\* Task.persistence.spec.ts holds two writes and checks their payloads.
---- MODULE TranscriptReplacement ----
EXTENDS Naturals

CONSTANT PublishEarly
VARIABLES disk, screen, waiting, issued, result
vars == <<disk, screen, waiting, issued, result>>

Init ==
    /\ disk = 3
    /\ screen = 3
    /\ waiting = 0
    /\ issued = 0
    /\ result = "idle"

Start ==
    /\ waiting = 0
    /\ issued < 2
    /\ screen > 1
    /\ waiting' = screen - 1
    /\ issued' = issued + 1
    /\ screen' = IF PublishEarly THEN waiting' ELSE screen
    /\ result' = "pending"
    /\ UNCHANGED disk

Finish(saved) ==
    /\ waiting > 0
    /\ result' = IF saved THEN "written" ELSE "failed"
    /\ disk' = IF saved THEN waiting ELSE disk
    /\ screen' = IF saved THEN waiting ELSE screen
    /\ waiting' = 0
    /\ UNCHANGED issued

Next == Start \/ (\E saved \in BOOLEAN : Finish(saved))
Spec == Init /\ [][Next]_vars

VisibleChatIsCommitted == screen = disk
====
