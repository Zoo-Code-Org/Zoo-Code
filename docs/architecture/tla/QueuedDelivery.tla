---- MODULE QueuedDelivery ----
\* Source: MessageQueueService.addMessage. Sink: Task.addToApiConversationHistory or an active ask.
\* Failure: a queued message is removed before the model or an ask receives it.
\* Invariant NoLoss: an added message remains queued, reaches a sink, or the user removes it.
\* Expected before the fix: EarlyAck fails after Claim, before Save. Safe holds.
\* Result: Safe passes in 8 states; EarlyAck fails in 3 states. Storage and expansion are Save or Fail.
\* Review: PR 3011 initial loss covered. Claude e91fd125: 0 covered, 1 added, 4 gaps.
\* The added user removal action checks conservation. Gaps: save liveness, rewind time, ask status, payload.
\* Review 2026-12-25: Claude 81b62562: 0 covered, 0 added, 2 gaps.
\* Saved-turn identity and superseded ask callbacks need Task tests; this model abstracts both.
\* Review 2026-12-25: Claude 49f4e709: 0 covered, 0 added, 2 gaps.
\* Post-wait release and failed-save counts need Task tests; Save is an oracle here.
\* Cost: both checks take under 2 seconds. Limitations: one message, no restart or concurrent process.

EXTENDS Naturals

CONSTANT Mode
VARIABLES added, queued, claimed, saved, delivered, editing, removed
vars == <<added, queued, claimed, saved, delivered, editing, removed>>

Init == /\ added = FALSE /\ queued = FALSE /\ claimed = FALSE
        /\ saved = FALSE /\ delivered = FALSE /\ editing = FALSE /\ removed = FALSE

Add == /\ ~added /\ added' = TRUE /\ queued' = TRUE
       /\ UNCHANGED <<claimed, saved, delivered, editing, removed>>

Claim == /\ queued /\ ~claimed /\ ~editing /\ claimed' = TRUE
         /\ queued' = IF Mode = "EarlyAck" THEN FALSE ELSE queued
         /\ UNCHANGED <<added, saved, delivered, editing, removed>>

Fail == /\ claimed /\ ~saved /\ claimed' = FALSE
        /\ queued' = TRUE
        /\ UNCHANGED <<added, saved, delivered, editing, removed>>

Save == /\ claimed /\ ~saved /\ saved' = TRUE /\ delivered' = TRUE
        /\ UNCHANGED <<added, queued, claimed, editing, removed>>

Ack == /\ claimed /\ saved /\ queued
       /\ queued' = FALSE /\ claimed' = FALSE
       /\ UNCHANGED <<added, saved, delivered, editing, removed>>

Ask == /\ queued /\ ~claimed /\ ~editing
       /\ queued' = FALSE /\ delivered' = TRUE
       /\ UNCHANGED <<added, claimed, saved, editing, removed>>

Edit == /\ queued /\ ~claimed /\ ~editing /\ editing' = TRUE
        /\ UNCHANGED <<added, queued, claimed, saved, delivered, removed>>

Commit == /\ editing /\ editing' = FALSE
          /\ UNCHANGED <<added, queued, claimed, saved, delivered, removed>>

Remove == /\ queued /\ ~saved /\ queued' = FALSE /\ claimed' = FALSE
          /\ editing' = FALSE /\ removed' = TRUE
          /\ UNCHANGED <<added, saved, delivered>>

Next == Add \/ Claim \/ Fail \/ Save \/ Ack \/ Ask \/ Edit \/ Commit \/ Remove
Spec == Init /\ [][Next]_vars
NoLoss == added => queued \/ delivered \/ removed
TypeOK == /\ added \in BOOLEAN /\ queued \in BOOLEAN /\ claimed \in BOOLEAN
          /\ saved \in BOOLEAN /\ delivered \in BOOLEAN
          /\ editing \in BOOLEAN /\ removed \in BOOLEAN
====
