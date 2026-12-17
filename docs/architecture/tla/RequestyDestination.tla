---- MODULE RequestyDestination ----
(* PR #3041. Source: the optional Requesty base URL and its API key.
   Sinks: resolver callers, settings links, task replacement, cache logs,
   retry policy, the headless host, and stdin EOF completion.
   Reject invalid URLs before use. Preserve valid custom origins. An invalid
   edit replaces the old handler with an inert one. Drafts send no balance
   query. Callbacks retain their destination. Invalid settings require user
   action; headless failures settle without cancel/reopen or a successful EOF.
   Cache diagnostics must not include credentials from a supplied URL.
   Every explicit URL class is treated as potentially sensitive.
   The cache-log rule is independent of the caller and URL parsing.
   Parsing and logging are policy oracles. This model does not implement URL
   parsing or prove DNS, redirect, server-callback, or runtime correctness.
   Existing tests cover URL validation, consent, handler replacement, refresh
   failure logs, and host/EOF cases, but not all log sinks or secret placements.
   NoSecretInLog holds by construction in the base. RawCache checks policy
   sensitivity, not production logging behavior.
   Prior review ratchet: 0 covered, 9 added, 2 gaps. The gaps were rendered UI
   ordering and host cancellation behavior. EOF actions retain both failure
   orders; cancellation liveness and rendered wording remain outside them.
   PR #3041 records the earlier reviews and replays, including the retired
   models: https://github.com/Zoo-Code-Org/Zoo-Code/pull/3041.
   Simplification expected: retain 104 inputs, 126 states, and all thirteen
   existing fault checks. Add the cache-log check without adding state.
   RequestyDialogHost modeled removed userinfo display. InvalidRejected now
   rejects userinfo before consent. UrlRedaction modeled a removed regex;
   its current cache-log rule moves here. The two historical fault variants
   are retired; current userinfo and logging regression tests remain.
   Cost: about one hour for prior reviews; about 15 minutes to simplify and
   check this model. No new implementation behavior was found.
   Results: 126 states; the base passes and all fourteen faults fail. The
   thirteen earlier faults keep their outcomes. Each old configuration only
   adds LogRawCache = FALSE; the destination and EOF rules are unchanged.
   The focused test suites pass; their coverage limits are stated above.
*)
CONSTANT LogRawCache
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
CacheLogsCredentials == LogRawCache /\ input.class # "absent"
NoSecretInLog == ~CacheLogsCredentials
StreamFailureReported == (streamFatal /\ streamStage = "done") => streamOutcome = "error"
Spec == Init /\ [][Next]_<<input,streamStage,streamFatal,streamOutcome>>
====
