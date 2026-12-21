\* Models postStateToWebview and webviewMessageHandler ask responses.
\* A failed launch post must not end hydration.
\* A stale approval must not answer another ask.
\* Cost: one delivery result or one response across image resolution.
\* Native delivery and task identity checks are inputs.
\* Added 2 from PR #2749 review 6407799648.
\* TLC passed 9 states. Both fault controls violated their invariants.
---- MODULE WebviewDeliverySafety ----
CONSTANT FinishHydration(_), AcceptResponse(_, _)
VARIABLES phase, delivered, currentAtStart, currentAtEnd, accepted
vars == <<phase, delivered, currentAtStart, currentAtEnd, accepted>>
Init == /\ phase = "start"
        /\ delivered = FALSE /\ currentAtStart = FALSE /\ currentAtEnd = FALSE /\ accepted = FALSE
Post == /\ phase = "start" /\ delivered' \in BOOLEAN
        /\ phase' = "posted" /\ accepted' = FinishHydration(delivered')
        /\ UNCHANGED <<currentAtStart, currentAtEnd>>
Receive == /\ phase = "start" /\ currentAtStart' \in BOOLEAN
           /\ phase' = "resolving" /\ UNCHANGED <<delivered, currentAtEnd, accepted>>
Respond == /\ phase = "resolving" /\ currentAtEnd' \in BOOLEAN
           /\ phase' = "responded" /\ accepted' = AcceptResponse(currentAtStart, currentAtEnd')
           /\ UNCHANGED <<delivered, currentAtStart>>
Next == Post \/ Receive \/ Respond
Spec == Init /\ [][Next]_vars
DeliveryRequired == phase = "posted" => (accepted = delivered)
ScopedResponse == phase = "responded" => (accepted = (currentAtStart /\ currentAtEnd))
====
