---- MODULE RequestyDestination ----
(* PR #3041. Source: the optional Requesty base URL and a bound API key.
   Sinks: getRequestyKeyInfo, getRequestyModels, RequestyHandler constructor,
   handleUri consent, and OAuth and balance link rendering. toRequestyServiceUrl is their shared resolver.
   Related: UrlRedaction models logging, not destination selection.
   Failure F1: an invalid explicit URL sends a key to a default destination.
   Failure F2: a custom hostname is rewritten to a different origin.
   Failure F3: a valid configured destination is rejected.
   Failure F4: a rejected URL throws during settings link rendering.
   Invariants: InvalidRejected, CustomOriginPreserved, ValidAccepted,
   RenderSafe, and InvalidRenderHasNoLink.
   Expected: reproduce partial validation and hostname replacement; no new finding.
   Authored after review and initial edits. Parsing is a class oracle; this
   model does not copy WHATWG parsing or claim DNS and redirect protection.
   The oracle classes admit normal custom servers, lookalikes and custom ports.
   Initial base: 32 inputs, pass. PartialGuard fails InvalidRejected.
   RewriteCustom fails CustomOriginPreserved. RejectValid fails ValidAccepted.
   Replay: model discovery sends the custom bearer key to public Requesty for
   an invalid URL; the original PR fails six caller tests. No new finding.
   Cost: about 8 minutes for the first model and replay.
   Ratchet round 1, PR #3041 local adversarial review: 0 covered, 1 added, 0 gap.
   Added OAuth and balance render callers plus RenderSafe after the reviewer
   reproduced a settings render failure. UI fields can hold incomplete URLs.
   The first model did not express render failure. Extended base: 48 inputs,
   pass. UncaughtRender fails RenderSafe. Ten real-resolver render tests fail
   before the catch and all 14 webview tests pass after it.
*)
CONSTANTS SharedReject, RewriteCustom, RejectValid, RenderGuard
VARIABLE input
Callers == {"keyInfo", "models", "completion", "deepLink", "oauthLink", "balanceLink"}
Classes == {"absent", "official", "custom", "lookalike", "port", "invalid", "scheme", "userinfo"}
Inputs == [caller : Callers, class : Classes]
Bad == input.class \in {"invalid", "scheme", "userinfo"}
Custom == input.class \in {"custom", "lookalike", "port"}
Destination == IF Bad
               THEN IF SharedReject \/ input.caller = "keyInfo" THEN "reject" ELSE "official"
               ELSE IF RejectValid THEN "reject"
               ELSE IF Custom /\ RewriteCustom THEN "other"
               ELSE IF input.class = "absent" THEN "official" ELSE input.class
RenderCaller == input.caller \in {"oauthLink", "balanceLink"}
RenderOutcome == IF RenderCaller /\ Bad /\ SharedReject
                 THEN IF RenderGuard THEN "empty" ELSE "throw"
                 ELSE "render"
RenderSafe == RenderOutcome # "throw"
InvalidRenderHasNoLink == (RenderCaller /\ Bad) => RenderOutcome = "empty"
Init == input \in Inputs
Next == UNCHANGED input
InvalidRejected == Bad => Destination = "reject"
CustomOriginPreserved == Custom => Destination = input.class
ValidAccepted == ~Bad => Destination # "reject"
Spec == Init /\ [][Next]_input
====
