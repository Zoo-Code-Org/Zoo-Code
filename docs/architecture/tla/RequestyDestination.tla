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
   Invariants: InvalidRejected, CustomOriginPreserved, ValidAccepted, RenderSafe,
   InvalidRenderHasNoLink, NoPreviousHandlerUse, NoDraftBalanceQuery,
   CallbackOriginBound, InvalidRetryRequiresUser, and HeadlessErrorSettled, NoFailureRehydrate, and StreamFailureReported.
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
   Ratchet round 2 (Claude): constructor rejection leaves the old task handler active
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
   Historical round-2 base: 80 inputs, pass. Eight sabotage configurations fail.
   The real refresh replay also rejects before posting a reply on the old handler.
   Property tests check custom origins across schemes, ports, and hostnames.
   Cost: about 20 additional minutes for the extensions, replays, and checks.
   Failure F5: invalid settings keep the previous handler active.
   Failure F6: a draft destination triggers an authenticated balance query.
   Failure F7: the supplied custom callback omits its destination.
   Failure F8: auto-approval retries a fixed invalid URL without user action.
   Ratchet round 3 (Claude): retry classification added; expected invalid
   configuration to enter the manual error path. Real cache refresh replay
   and log assertions cover the cache boundary; UrlRedaction models the log.
   These are decision-table policy oracles, not production-code refinement.
   Property tests exercise each boundary; sabotage flags test model sensitivity.
   Extended base: 88 inputs, pass; all nine sabotage configurations fail.
   InvalidRetryRequiresUser maps to the real Task.attemptApiRequest test: the
   old branch reaches automatic backoff; the fix asks for user action instead.
   Invalid UI reason and refresh-error events are checked in webview tests;
   this model does not represent rendered wording or notification ordering (gap).
   Cost: about 15 minutes for the third ratchet and real-boundary replays.
   Ratchet round 4 (Claude): the headless host waits forever on api_req_failed.
   The first fix sent cancelTask and a negative answer. CLI dispatcher tests
   passed but did not cover completion. Claude round 5 traced cancel rehydrate
   and automatic resume: this can loop. The initial policy oracle missed that
   boundary (1 gap). NoFailureRehydrate now forbids cancellation on failure
   (1 added). HeadlessSettles means rejecting the host run, not answering an ask.
   Source: Task manual validation ask; sink: ExtensionHost.waitForTaskCompletion.
   Expected: the run rejects without cancel or reopen; transient retries and
   interactive asks retain their existing behavior. Two public host-run tests
   fail before the change. They cover new and updated messages, listener cleanup,
   and a later successful turn. This table does not model cancellation liveness.
   Translation completeness is checked by CI separately. Base: 96 inputs, pass;
   all eleven sabotage configurations fail. The 106 host/dispatcher tests pass.
   Cost: about ten minutes for the host-boundary correction and replays.
   Ratchet round 6 (Claude): stdin EOF can await a task rejection that its catch
   converts to a resolved promise, then exit successfully (1 added). Expected:
   propagate fatalStreamError after the final await and before polling an old ask.
   StreamFail, StreamEof and StreamWaitEnds explore failure before and after EOF.
   The oracle Bad selects a failing run; successful runs take StreamSuccess.
   Source: host run rejection; sink: runStdinStreamMode EOF result. Real readline
   tests replay both event orders and a successful run. The stream is fatal on
   failure; only direct host callers can start a later turn. The before-EOF
   failure branch also preserves the original error rather than a later idle-ask
   error; PreserveEofCause sabotages that guard. The base passes with 104 input
   cases and 126 states. All thirteen sabotage configurations fail. Both EOF
   failure orders and the successful-run test pass.
   Cost: about ten minutes for this extension and the public EOF regression.
*)
CONSTANT RetryInvalid, HeadlessSettles, CancelOnFailure, PropagateEofError, PreserveEofCause
CONSTANTS SharedReject, RewriteCustom, RejectValid, RenderGuard, ConstructorReject, QueryDraftBalance, KeepInvalidLink, BindCustomCallback
VARIABLES input, streamStage, streamFatal, streamOutcome
Callers == {"keyInfo", "models", "completion", "deepLink", "oauthLink", "balanceLink", "taskSwitch", "refresh", "balanceEdit", "oauthCallback", "retry", "headlessRetry", "stdinEof"}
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
Init == /\ input \in Inputs
        /\ streamStage = (IF input.caller = "stdinEof" THEN "open" ELSE "unused")
        /\ streamFatal = FALSE /\ streamOutcome = "pending"
StreamFail == /\ input.caller = "stdinEof" /\ Bad /\ ~streamFatal
              /\ streamStage \in {"open","waiting"} /\ streamFatal' = TRUE
              /\ UNCHANGED <<input,streamStage,streamOutcome>>
StreamEof == /\ input.caller = "stdinEof" /\ streamStage = "open"
             /\ streamStage' = (IF streamFatal THEN "done" ELSE "waiting")
             /\ streamOutcome' = (IF streamFatal THEN IF PreserveEofCause THEN "error" ELSE "otherError" ELSE "pending")
             /\ UNCHANGED <<input,streamFatal>>
StreamWaitEnds == /\ streamStage = "waiting" /\ streamFatal
                  /\ streamStage' = "done"
                  /\ streamOutcome' = (IF PropagateEofError THEN "error" ELSE "success")
                  /\ UNCHANGED <<input,streamFatal>>
StreamSuccess == /\ input.caller = "stdinEof" /\ ~Bad
                 /\ streamStage \in {"open","waiting"} /\ streamStage' = "done"
                 /\ streamOutcome' = "success" /\ UNCHANGED <<input,streamFatal>>
Next == StreamFail \/ StreamEof \/ StreamWaitEnds \/ StreamSuccess
InvalidRejected == Bad => Destination = "reject"
CustomOriginPreserved == (Custom /\ input.caller # "balanceEdit") => Destination = input.class
ValidAccepted == (~Bad /\ input.caller # "balanceEdit") => Destination # "reject"
TaskDestination == IF input.caller = "taskSwitch" /\ Bad /\ ConstructorReject THEN "previous" ELSE Destination
NoPreviousHandlerUse == (input.caller = "taskSwitch" /\ Bad) => TaskDestination = "reject"
NoDraftBalanceQuery == input.caller = "balanceEdit" => Destination = "reject"
CallbackDestination == IF input.caller = "oauthCallback" /\ Custom /\ ~BindCustomCallback THEN "official" ELSE Destination
CallbackOriginBound == (input.caller = "oauthCallback" /\ Custom) => CallbackDestination = input.class
InvalidRetryRequiresUser == (input.caller = "retry" /\ Bad) => ~RetryInvalid
NoFailureRehydrate == input.caller = "headlessRetry" => ~CancelOnFailure
HeadlessErrorSettled == input.caller = "headlessRetry" => HeadlessSettles
StreamFailureReported == (streamFatal /\ streamStage = "done") => streamOutcome = "error"
Spec == Init /\ [][Next]_<<input,streamStage,streamFatal,streamOutcome>>
====
