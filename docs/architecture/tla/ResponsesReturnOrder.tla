---- MODULE ResponsesReturnOrder ----
\* Source: OpenAiHandler.completePrompt, the non-streaming Responses branch: once
\*   client.responses.create fulfills, the request finally releases the
\*   request-local bridge, assertResponsesApiSuccess runs on the payload, and the
\*   completion is read off response.output.
\* Sink: what the awaiting caller receives - the completion text, or the verdict
\*   that replaces it.
\* Failure 1: responses.create fulfills just before the caller stops, the await
\*   still hands back the fulfilled response, and a caller that pressed stop is
\*   told the prompt completed. Invariant: AnswerOnlyUnstopped.
\* Failure 2: the post-response check reads the signal the SDK was handed instead
\*   of the caller's own. That signal also carries the request deadline, so a
\*   deadline cancels an answer that arrived in time for a caller that is still
\*   waiting. Invariant: AbortNeedsCallerStop.
\* Failure 3: the check runs ahead of assertResponsesApiSuccess, so a stop landing
\*   in the same turn replaces the failure the payload itself reported (status
\*   failed or incomplete) and the caller loses the verdict the endpoint sent.
\*   Invariant: PayloadFailureKeepsItsCause.
\* Oracles: when the caller stops, whether the deadline fires, and what status the
\*   fulfilled payload carries. The transport, the SDK own abort handling, retries
\*   and their verdicts are outside this model: there is no rejected-request path
\*   here, so the deadline exists only to show that the signal handed to the SDK is
\*   not a faithful reading of the caller stop. The verdict a stopped caller gets
\*   keeps its shape (name AbortError, message ending aborted); this model names
\*   the verdict, it does not spell its message.
\* Expected before any run: with the check present, reading the caller own signal
\*   and running after the status assertion, all three invariants hold even though
\*   the reachable orders include a stop landing between the arrival and the
\*   reading of the output. The no-check shape must fail AnswerOnlyUnstopped. The
\*   merged-signal shape must fail AbortNeedsCallerStop. The check-ahead-of-
\*   assertion shape must fail PayloadFailureKeepsItsCause. If any of those four
\*   does not behave that way, the model or the invariant is wrong, not the code.
\* Actual findings after the run, over the four committed configs and five scratch
\*   probes: ResponsesReturnOrder.cfg passes (57 states generated, 32 distinct, depth 6).
\*   NoCheck.cfg violates AnswerOnlyUnstopped after 43 generated and 24 distinct along
\*   CallerStops, ResponseArrives, AssertStatus, ProviderDecides: the caller had stopped and
\*   the answer was handed over as completed. MergedSignal.cfg violates AbortNeedsCallerStop
\*   after 47 generated and 26 distinct along DeadlineFires, ResponseArrives, AssertStatus,
\*   ProviderDecides: the deadline, not the caller, cancelled an answer that arrived in time.
\*   CheckAheadOfAssert.cfg violates PayloadFailureKeepsItsCause after 54 generated and 30
\*   distinct along CallerStops, PayloadReportsFailure, ResponseArrives, AssertStatus,
\*   ProviderDecides: verdict abortContract carrying cause abort although the payload had
\*   reported its own failure. Each config matched its expectation, so check.sh printed no
\*   WRONG line.
\*   Five scratch probes, all on the fixed constants, came back violated, so the witnesses
\*   are reachable and no invariant is satisfied by an empty set: the caller stopping while
\*   the fulfilled answer sat unread (8 states), the same stop between the arrival and the
\*   decision point (25 generated, 16 distinct), a delivered answer for a caller that never
\*   stopped (36 generated, 20 distinct), a cancellation verdict being produced at all (43
\*   generated, 24 distinct), and a cancellation verdict carrying the payload failure (54
\*   generated, 30 distinct). Beyond TypeOK and the three invariants the fixed run found
\*   nothing new: a null result, and a null result is data.
\* Replay on the real code, one test row per counterexample, in
\*   api/providers/__tests__/openai.cancellation.spec.ts. The NoCheck counterexample is the
\*   row "does not return a fulfilled Responses completion when the caller stopped before it
\*   was read": on the code without the check that row fails with "Expected the operation to
\*   reject", because the prompt resolves to the answer instead. The MergedSignal
\*   counterexample is the row "returns a late Responses answer when the request deadline
\*   fired and the caller never stopped": rewriting the check to read the merged request
\*   signal makes that row fail and leaves the other three green. The CheckAheadOfAssert
\*   counterexample is the row "keeps the failure the payload reported as the cause when the
\*   caller stopped in the same turn": moving the check above the success assertion makes
\*   that row fail and leaves the other three green. No counterexample was dropped as a false
\*   alarm. Those two rewrites were sabotage probes of my own rows, applied to a scratch
\*   copy of the source and reverted byte for byte; they are not committed and not mutants.
\* Checker status: TLA_JAR=<jar> ./check.sh ResponsesReturnOrder, run from this folder
\*   through WSL bash, exits 0: ok ResponsesReturnOrder.cfg (pass, 32 distinct states
\*   found), ok ResponsesReturnOrder.CheckAheadOfAssert.cfg (fail, 30), ok
\*   ResponsesReturnOrder.MergedSignal.cfg (fail, 26), ok ResponsesReturnOrder.NoCheck.cfg
\*   (fail, 24).
\* Toolchain: this Windows install has no java; the runs went through WSL bash against
\*   tla2tools.jar 2.19 of 08 August 2024, sha256
\*   936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88, kept outside the repo.
\*   Reproduce with TLA_JAR=<jar> ./check.sh ResponsesReturnOrder in any shell that has a
\*   JVM. No CI step runs it yet.
\* Cost: 6 actions, 4 constants, 6 variables, 3 invariants and 4 committed configs, plus one
\*   scratch probe module holding 5 probes. The whole state space is 57 generated and 32
\*   distinct states, and every run finished in well under two seconds, java start-up being
\*   most of the wall clock. Agent time, as a wall-clock estimate: about 20 minutes - reading
\*   the branch, writing the three failures and their invariants, then the model, the four
\*   configs, the gate and the probes. Two earlier probe attempts were rejected by TLC rather
\*   than by an invariant: a scratch copy whose file name did not match its MODULE line failed
\*   parsing, and the first probe configs named invariants that a config file cannot define.
\*   Both are recorded, not quietly fixed.
\* Review counts for this spec: 0 covered, 1 added, 0 gap. The added row is PR #1311 thread
\*   4789519802, which asks for the same post-response check on the Responses branch; this
\*   spec did not exist before that thread, so nothing in it could have caught the finding.
\*   The nearest existing spec, OpenAICompatibleResponses, models the request boundary
\*   (routing, option loss, listener release) and cannot express an ordering that happens
\*   after the response arrives, so it covers nothing here. Stance caveat, stated plainly: the
\*   ratchet follows the review instead of preceding it - the model was drafted after the fix,
\*   so the invariants could not have been written before reading the fix.
\* Scope, stated so a reader does not over-read it: one prompt at a time, one response
\*   arriving once. Retries, the SDK own abort and timeout handling of a rejected request, and
\*   therefore the timeout verdict itself are outside this model, because it has no
\*   rejected-request path; the deadline variable exists only to show that the signal handed
\*   to the SDK is not a faithful reading of the caller stop. The streaming Responses route,
\*   the Chat Completions branch that already carries the check, and the name and message of
\*   the verdict are pinned by rows in api/providers/__tests__/openai.cancellation.spec.ts and
\*   openai.spec.ts instead. A spec checks the model, not the code.

EXTENDS Naturals

CONSTANT CheckRunsAtAll         \* TRUE: the post-response cancellation check exists
CONSTANT CheckReadsCaller       \* TRUE: reads the caller signal; FALSE: the signal the SDK was handed
CONSTANT CheckAfterAssert       \* TRUE: runs after the status assertion; FALSE: ahead of it
CONSTANT DeadlineCarriesRequest \* TRUE: the request signal also carries a deadline, so one can fire

VARIABLE phase    \* "awaiting": the create call is open; "payload": the fulfilled response
                  \*   is in the provider hands and nothing has read it; "asserted": the status
                  \*   assertion has run; "done": the caller has its verdict
VARIABLE verdict  \* "open": no verdict yet; "delivered": the caller holds the completion text;
                  \*   "abortContract": the caller holds its own cancellation error;
                  \*   "payloadFailure": the caller holds the failure the payload reported
VARIABLE cause    \* what the cancellation verdict carries: "none", "abort" (the stop itself),
                  \*   "payload" (the failure the payload reported, kept as the cause)
VARIABLE stopped  \* TRUE once the caller has aborted
VARIABLE deadline   \* TRUE once the request own deadline has fired
VARIABLE failed     \* TRUE when the fulfilled payload reports its own terminal failure

vars == <<phase, verdict, cause, stopped, deadline, failed>>

TypeOK ==
  /\ phase \in {"awaiting", "payload", "asserted", "done"}
  /\ verdict \in {"open", "delivered", "abortContract", "payloadFailure"}
  /\ cause \in {"none", "abort", "payload"}
  /\ stopped \in BOOLEAN
  /\ deadline \in BOOLEAN
  /\ failed \in BOOLEAN

Init ==
  /\ phase = "awaiting"
  /\ verdict = "open"
  /\ cause = "none"
  /\ stopped = FALSE
  /\ deadline = FALSE
  /\ failed = FALSE

\* The three oracles. Each may land at any point up to the moment the provider
\*   decides what to hand back; a later event cannot change that verdict, so it is
\*   out of scope here. A stop that arrives while the call is still open is allowed
\*   too, because the SDK is an oracle here and it may still fulfill: that is the
\*   shape of the interleaving Failure 1 is about.
CallerStops ==
  /\ phase \in {"awaiting", "payload", "asserted"}
  /\ ~stopped
  /\ stopped' = TRUE
  /\ UNCHANGED <<phase, verdict, cause, deadline, failed>>

DeadlineFires ==
  /\ DeadlineCarriesRequest
  /\ phase \in {"awaiting", "payload", "asserted"}
  /\ ~deadline
  /\ deadline' = TRUE
  /\ UNCHANGED <<phase, verdict, cause, stopped, failed>>

PayloadReportsFailure ==
  /\ phase \in {"awaiting", "payload"}
  /\ ~failed
  /\ failed' = TRUE
  /\ UNCHANGED <<phase, verdict, cause, stopped, deadline>>

\* The awaited call fulfills. Nothing has looked at the payload yet, which is the
\*   interleaving Failure 1 is about: the answer exists and only the provider can
\*   decide what to do with it.
ResponseArrives ==
  /\ phase = "awaiting"
  /\ phase' = "payload"
  /\ UNCHANGED <<verdict, cause, stopped, deadline, failed>>

\* The status assertion is the next statement in the branch whatever the payload
\*   says; whether it throws is settled together with the verdict below.
AssertStatus ==
  /\ phase = "payload"
  /\ phase' = "asserted"
  /\ UNCHANGED <<verdict, cause, stopped, deadline, failed>>

\* Which signal the cancellation check answers from. The signal handed to the SDK
\*   is aborted when either the caller stopped or the deadline fired, so reading it
\*   treats a deadline as a stop.
StoppedRead ==
  IF CheckRunsAtAll /\ ~CheckReadsCaller
  THEN stopped \/ deadline
  ELSE stopped

\* The verdict the provider hands back, in the order the fixed code uses: the
\*   payload's own failure first, then the caller stop, then the completion.
Decide ==
  IF CheckAfterAssert /\ failed
  THEN (IF stopped THEN "abortContract" ELSE "payloadFailure")
  ELSE IF CheckRunsAtAll /\ StoppedRead
       THEN "abortContract"
       ELSE (IF failed THEN "payloadFailure" ELSE "delivered")

ProviderDecides ==
  /\ phase = "asserted"
  /\ verdict = "open"
  /\ phase' = "done"
  /\ verdict' = Decide
  /\ cause' = (IF Decide = "abortContract"
               THEN (IF CheckAfterAssert /\ failed THEN "payload" ELSE "abort")
               ELSE "none")
  /\ UNCHANGED <<stopped, deadline, failed>>

Next ==
  CallerStops \/ DeadlineFires \/ PayloadReportsFailure \/ ResponseArrives
    \/ AssertStatus \/ ProviderDecides

Spec ==
  Init /\ [][Next]_vars
    /\ WF_vars(ResponseArrives) /\ WF_vars(AssertStatus) /\ WF_vars(ProviderDecides)

\* Opposite of Failure 1: a caller that stopped is handed the completed prompt.
AnswerOnlyUnstopped == verdict = "delivered" => ~stopped

\* Opposite of Failure 2: a cancellation verdict that no caller stop explains.
AbortNeedsCallerStop == verdict = "abortContract" => stopped

\* Opposite of Failure 3: the payload reported its own failure, the caller stopped
\*   in the same turn, and the cancellation error dropped that verdict instead of
\*   carrying it.
PayloadFailureKeepsItsCause ==
  failed /\ stopped /\ verdict = "abortContract" => cause = "payload"
====
