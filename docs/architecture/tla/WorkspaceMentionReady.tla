\* Models WorkspaceIgnoreRules.validateMentionAccess and Task.recursivelyMakeClineRequests.
\* Expect a pending read to delay only its own mention. Cancelled content must not enter history.
\* Cost: one mention, an unrelated pending root, and one task cancellation.
\* TLC passed 7 states. The ready and cancel controls violated their respective invariants.
---- MODULE WorkspaceMentionReady ----
VARIABLES ready, unrelatedPending, cancelled, result, saved
vars == <<ready, unrelatedPending, cancelled, result, saved>>
Init == /\ ready = FALSE /\ unrelatedPending = TRUE /\ cancelled = FALSE
        /\ result = "pending" /\ saved = FALSE
Load == /\ ~ready /\ ready' = TRUE /\ UNCHANGED <<unrelatedPending, cancelled, result, saved>>
Cancel == /\ ~cancelled /\ ~saved /\ cancelled' = TRUE /\ UNCHANGED <<ready, unrelatedPending, result, saved>>
MayRead == ready
MaySave == ~cancelled
Resolve == /\ result = "pending" /\ MayRead /\ result' = "content"
           /\ UNCHANGED <<ready, unrelatedPending, cancelled, saved>>
Save == /\ result = "content" /\ ~saved /\ MaySave /\ saved' = TRUE
        /\ UNCHANGED <<ready, unrelatedPending, cancelled, result>>
Next == Load \/ Cancel \/ Resolve \/ Save
Spec == Init /\ [][Next]_vars
WaitForRules == result = "content" => ready
CancelledTurnNotSaved == cancelled => ~saved
====
