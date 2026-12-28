---- MODULE QueuedFirstTurn ----
\* Source: a queued message arrives while Task builds the first request.
\* Sink: MessageManager deletes the feedback row and rewinds API history.
\* Failure: deleting feedback also deletes the original task turn.
\* Invariant TaskPreserved: deleting feedback leaves the original task turn.
\* Expected before the guard: EarlyMerge fails when feedback precedes FirstRequest.
\* Result: Deferred passes in 6 states; EarlyMerge fails in 6. A real-code regression tests the boundary.
\* Review: PR 3011, Claude session ea36ace7, Blocking first-turn history loss.
\* Cost: both checks take under 2 seconds. Limitations: one task and feedback; timestamps are abstracted.

EXTENDS Naturals
CONSTANT Mode
VARIABLES taskSaved, taskPresent, feedbackQueued, feedbackMerged, mergedWithTask, deleted
vars == <<taskSaved, taskPresent, feedbackQueued, feedbackMerged, mergedWithTask, deleted>>

Init == /\ taskSaved = FALSE /\ taskPresent = FALSE /\ feedbackQueued = FALSE
        /\ feedbackMerged = FALSE /\ mergedWithTask = FALSE /\ deleted = FALSE

QueueFeedback == /\ ~feedbackQueued /\ ~feedbackMerged /\ ~deleted
                 /\ feedbackQueued' = TRUE
                 /\ UNCHANGED <<taskSaved, taskPresent, feedbackMerged, mergedWithTask, deleted>>

FirstRequest == /\ ~taskSaved
                /\ taskSaved' = TRUE /\ taskPresent' = TRUE
                /\ mergedWithTask' = (Mode = "EarlyMerge" /\ feedbackQueued)
                /\ feedbackMerged' = (Mode = "EarlyMerge" /\ feedbackQueued)
                /\ feedbackQueued' = IF Mode = "EarlyMerge" THEN FALSE ELSE feedbackQueued
                /\ UNCHANGED deleted

NextRequest == /\ taskSaved /\ feedbackQueued
               /\ feedbackQueued' = FALSE /\ feedbackMerged' = TRUE
               /\ UNCHANGED <<taskSaved, taskPresent, mergedWithTask, deleted>>

DeleteFeedback == /\ feedbackMerged /\ ~deleted
                  /\ deleted' = TRUE
                  /\ taskPresent' = ~mergedWithTask
                  /\ UNCHANGED <<taskSaved, feedbackQueued, feedbackMerged, mergedWithTask>>

Next == QueueFeedback \/ FirstRequest \/ NextRequest \/ DeleteFeedback
Spec == Init /\ [][Next]_vars
TaskPreserved == taskSaved /\ deleted => taskPresent
TypeOK == /\ taskSaved \in BOOLEAN /\ taskPresent \in BOOLEAN /\ feedbackQueued \in BOOLEAN
          /\ feedbackMerged \in BOOLEAN /\ mergedWithTask \in BOOLEAN /\ deleted \in BOOLEAN
====
