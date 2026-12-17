---- MODULE RequestyDestination ----
(* PR #3041. Source: the optional Requesty base URL and a bound API key.
   Sinks: getRequestyKeyInfo, getRequestyModels, RequestyHandler requests,
   handleUri consent, model refresh, task handler replacement, and settings
   links. toRequestyServiceUrl is their shared resolver.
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
   Claude round 2: constructor rejection leaves the old task handler active
   and prevents new-task and refresh completion (1 added). Expected: an inert
   handler replaces the old one, then rejects before cache, SDK, or network.
   Draft balance queries can send keys to partial hostnames (1 added).
   Expected: query only the saved pair; do not mount a draft balance query.
   Draft queries have no destination; origin and accept invariants apply to
   enabled callers. Applying them to drafts gave one model false alarm.
   Custom OAuth callback URLs must carry their configured base URL (1 added).
   The callback server is assumed to retain the supplied query.
   Unsolicited callbacks still require consent; this model does not prove server behavior.
   Invalid rendered controls must not retain a working link (1 added).
   The first invariant was written before these edits. The old constructor
   fails the real Task.updateApiConfiguration and three direct handler tests.
   Extended base: 80 inputs, pass. All eight sabotage configurations fail.
   The real refresh replay also rejects before posting a reply on the old handler.
   Property tests check custom origins across schemes, ports, and hostnames.
   Cost: about 20 additional minutes for the extensions, replays, and checks.
*)
CONSTANTS SharedReject, RewriteCustom, RejectValid, RenderGuard, ConstructorReject, QueryDraftBalance, KeepInvalidLink, BindCustomCallback
VARIABLE input
Callers == {"keyInfo", "models", "completion", "deepLink", "oauthLink", "balanceLink", "taskSwitch", "refresh", "balanceEdit", "oauthCallback"}
Classes == {"absent", "official", "custom", "lookalike", "port", "invalid", "scheme", "userinfo"}
Inputs == [caller : Callers, class : Classes]
Bad == input.class \in {"invalid", "scheme", "userinfo"}
Custom == input.class \in {"custom", "lookalike", "port"}
Destination == IF input.caller = "balanceEdit" /\ ~QueryDraftBalance THEN "reject"
               ELSE IF Bad
               THEN IF SharedReject \/ input.caller = "keyInfo" THEN "reject" ELSE "official"
               ELSE IF RejectValid THEN "reject"
               ELSE IF Custom /\ RewriteCustom THEN "other"
               ELSE IF input.class = "absent" THEN "official" ELSE input.class
RenderCaller == input.caller \in {"oauthLink", "balanceLink"}
RenderOutcome == IF RenderCaller /\ Bad /\ SharedReject
                 THEN IF RenderGuard THEN IF KeepInvalidLink THEN "render" ELSE "empty" ELSE "throw"
                 ELSE "render"
RenderSafe == RenderOutcome # "throw"
InvalidRenderHasNoLink == (RenderCaller /\ Bad) => RenderOutcome = "empty"
Init == input \in Inputs
Next == UNCHANGED input
InvalidRejected == Bad => Destination = "reject"
CustomOriginPreserved == (Custom /\ input.caller # "balanceEdit") => Destination = input.class
ValidAccepted == (~Bad /\ input.caller # "balanceEdit") => Destination # "reject"
TaskDestination == IF input.caller = "taskSwitch" /\ Bad /\ ConstructorReject THEN "previous" ELSE Destination
NoPreviousHandlerUse == (input.caller = "taskSwitch" /\ Bad) => TaskDestination = "reject"
NoDraftBalanceQuery == input.caller = "balanceEdit" => Destination = "reject"
CallbackDestination == IF input.caller = "oauthCallback" /\ Custom /\ ~BindCustomCallback THEN "official" ELSE Destination
CallbackOriginBound == (input.caller = "oauthCallback" /\ Custom) => CallbackDestination = input.class
Spec == Init /\ [][Next]_input
====
