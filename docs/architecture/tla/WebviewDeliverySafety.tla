\* Models postStateToWebview and webviewMessageHandler ask responses.
\* A failed launch post must not end hydration.
\* A stale approval must not answer another ask.
\* Cost: one delivery result or one response across image resolution.
\* A post deferred during launch must be sent after delivery.
\* Native delivery and task identity checks are inputs.
\* Added 3 from PR #2749 reviews 6407799648 and 6444800107.
\* TLC passed 18 states. All three fault controls violated their invariants.
---- MODULE WebviewDeliverySafety ----
CONSTANT FinishHydration(_), AcceptResponse(_, _), CatchUp(_)
VARIABLES phase, delivered, currentAtStart, currentAtEnd, accepted, deferred, caughtUp
vars == <<phase, delivered, currentAtStart, currentAtEnd, accepted, deferred, caughtUp>>
Init == /\ phase = "start"
        /\ delivered = FALSE /\ currentAtStart = FALSE /\ currentAtEnd = FALSE /\ accepted = FALSE /\ deferred = FALSE /\ caughtUp = FALSE
Post == /\ phase = "start" /\ delivered' \in BOOLEAN
        /\ phase' = "posted" /\ accepted' = FinishHydration(delivered')
        /\ caughtUp' = (delivered' /\ CatchUp(deferred))
        /\ UNCHANGED <<currentAtStart, currentAtEnd, deferred>>
Receive == /\ phase = "start" /\ currentAtStart' \in BOOLEAN
           /\ phase' = "resolving" /\ UNCHANGED <<delivered, currentAtEnd, accepted, deferred, caughtUp>>
Respond == /\ phase = "resolving" /\ currentAtEnd' \in BOOLEAN
           /\ phase' = "responded" /\ accepted' = AcceptResponse(currentAtStart, currentAtEnd')
           /\ UNCHANGED <<delivered, currentAtStart, deferred, caughtUp>>
Defer == /\ phase = "start" /\ ~deferred /\ deferred' = TRUE
         /\ UNCHANGED <<phase, delivered, currentAtStart, currentAtEnd, accepted, caughtUp>>
Next == Defer \/ Post \/ Receive \/ Respond
Spec == Init /\ [][Next]_vars
DeliveryRequired == phase = "posted" => (accepted = delivered)
ScopedResponse == phase = "responded" => (accepted = (currentAtStart /\ currentAtEnd))
PostDeferredUpdate == phase = "posted" /\ delivered /\ deferred => caughtUp
====
