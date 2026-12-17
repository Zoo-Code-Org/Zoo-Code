---- MODULE RequestyDestination ----
(* PR #3041. Source: the optional Requesty base URL and a bound API key.
   Sinks: getRequestyKeyInfo, getRequestyModels, RequestyHandler constructor,
   and handleUri consent. toRequestyServiceUrl is their shared resolver.
   Related: UrlRedaction models logging, not destination selection.
   Failure F1: an invalid explicit URL sends a key to a default destination.
   Failure F2: a custom hostname is rewritten to a different origin.
   Failure F3: a valid configured destination is rejected.
   Invariants: InvalidRejected, CustomOriginPreserved, ValidAccepted.
   Expected: reproduce partial validation and hostname replacement; no new finding.
   Authored after review and initial edits. Parsing is a class oracle; this
   model does not copy WHATWG parsing or claim DNS and redirect protection.
   The oracle classes admit normal custom servers, lookalikes and custom ports.
   Base: 32 inputs, pass. PartialGuard fails InvalidRejected.
   RewriteCustom fails CustomOriginPreserved. RejectValid fails ValidAccepted.
   Replay: model discovery sends the custom bearer key to public Requesty for
   an invalid URL; the original PR fails six caller tests. No new finding.
   Cost: about 8 minutes for the first model and replay.
   Ratchet round 1: pending adversarial review.
*)
CONSTANTS SharedReject, RewriteCustom, RejectValid
VARIABLE input
Callers == {"keyInfo", "models", "completion", "deepLink"}
Classes == {"absent", "official", "custom", "lookalike", "port", "invalid", "scheme", "userinfo"}
Inputs == [caller : Callers, class : Classes]
Bad == input.class \in {"invalid", "scheme", "userinfo"}
Custom == input.class \in {"custom", "lookalike", "port"}
Destination == IF Bad
               THEN IF SharedReject \/ input.caller = "keyInfo" THEN "reject" ELSE "official"
               ELSE IF RejectValid THEN "reject"
               ELSE IF Custom /\ RewriteCustom THEN "other"
               ELSE IF input.class = "absent" THEN "official" ELSE input.class
Init == input \in Inputs
Next == UNCHANGED input
InvalidRejected == Bad => Destination = "reject"
CustomOriginPreserved == Custom => Destination = input.class
ValidAccepted == ~Bad => Destination # "reject"
Spec == Init /\ [][Next]_input
====
