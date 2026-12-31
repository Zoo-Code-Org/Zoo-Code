---- MODULE OpenRouterCancellation ----
\* Source: OpenRouterHandler.createMessage in src/api/providers/openrouter.ts (PR #3158).
\* Models bridgeExternalAbortSignal, rejectOnAbort(fetchModel), settleOnAbort(create),
\* SDK abort normalization, abortIfSignalled, post-loop abort check, ConsumerBreak,
\* and finally cleanup.
\*
\* Properties:
\* - NoSdkCallAfterAbort: no SDK request starts after caller abort.
\* - LookupAbortStopsBeforeSdk: a lookup cancelled while pending does not reach ready.
\* - NoYieldAfterAbort: no chunk or lastUsage yields after caller abort.
\* - NoSilentReturnAfterAbort: aborted streams do not complete normally.
\* - BridgeDetachedOnExit: removeExternalAbortListener runs on every exit path.
\* - TeardownAbortsInFlight: ConsumerBreak aborts teardownController on exit.
\*
\* Configs (run with OpenRouterCancellationMC.tla):
\* - OpenRouterCancellation.cfg (FixedMode): PASS (TypeOK + all 6 invariants).
\* - OpenRouterCancellation.AllowSdkCallAfterAbort.cfg: FAIL on NoSdkCallAfterAbort.
\* - OpenRouterCancellation.LookupNotRaced.cfg: FAIL on LookupAbortStopsBeforeSdk.
\* - OpenRouterCancellation.YieldAfterAbort.cfg: FAIL on NoYieldAfterAbort.
\* - OpenRouterCancellation.SilentStreamReturn.cfg: FAIL on NoSilentReturnAfterAbort.
\* - OpenRouterCancellation.BridgeLeak.cfg: FAIL on BridgeDetachedOnExit.
\* - OpenRouterCancellation.NoTeardownAbort.cfg: FAIL on TeardownAbortsInFlight.
\*
\* Expected (before run): FixedMode passes; each sabotage config fails its own invariant.
\* Cost: TLC verification under 1 second per config (single worker).
\* Results:
\* - OpenRouterCancellation.cfg: PASS exit 0 (53 generated, 43 distinct, depth 10).
\* - OpenRouterCancellation.AllowSdkCallAfterAbort.cfg: FAIL exit 12 (11 generated, 10 distinct, depth 5).
\* - OpenRouterCancellation.LookupNotRaced.cfg: FAIL exit 12 (8 generated, 8 distinct, depth 4).
\* - OpenRouterCancellation.YieldAfterAbort.cfg: FAIL exit 12 (22 generated, 17 distinct, depth 7).
\* - OpenRouterCancellation.SilentStreamReturn.cfg: FAIL exit 12 (23 generated, 17 distinct, depth 7).
\* - OpenRouterCancellation.BridgeLeak.cfg: FAIL exit 12 (7 generated, 7 distinct, depth 4).
\* - OpenRouterCancellation.NoTeardownAbort.cfg: FAIL exit 12 (31 generated, 24 distinct, depth 7).
EXTENDS Naturals

CONSTANT Variant

Modes == {
  "Fixed",
  "AllowSdkCallAfterAbort",
  "LookupNotRaced",
  "YieldAfterAbort",
  "SilentStreamReturn",
  "BridgeLeak",
  "NoTeardownAbort"
}

ASSUME Variant \in Modes

VARIABLES
  phase,
  callerAborted,
  bridgeAttached,
  teardownAborted,
  sdkStartedAfterAbort,
  abortedLookupReachedReady,
  chunks,
  yieldedAfterAbort,
  outcome

vars == <<
  phase,
  callerAborted,
  bridgeAttached,
  teardownAborted,
  sdkStartedAfterAbort,
  abortedLookupReachedReady,
  chunks,
  yieldedAfterAbort,
  outcome
>>

Init ==
  /\ phase = "init"
  /\ callerAborted = FALSE
  /\ bridgeAttached = TRUE
  /\ teardownAborted = FALSE
  /\ sdkStartedAfterAbort = FALSE
  /\ abortedLookupReachedReady = FALSE
  /\ chunks = 0
  /\ yieldedAfterAbort = FALSE
  /\ outcome = "none"

\* The caller aborts at any active point. During pendingCreate, settleOnAbort exits
\* immediately without waiting for the SDK promise to settle.
CallerAbort ==
  /\ ~callerAborted
  /\ phase \in {"init", "lookup", "ready", "pendingCreate", "streaming"}
  /\ callerAborted' = TRUE
  /\ IF phase = "pendingCreate"
     THEN /\ phase' = "exiting"
          /\ outcome' = "aborted"
     ELSE UNCHANGED <<phase, outcome>>
  /\ UNCHANGED <<bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* Start model lookup unless the pre-abort guard already saw a caller abort.
StartLookup ==
  /\ phase = "init"
  /\ IF callerAborted
     THEN /\ phase' = "exiting"
          /\ outcome' = "aborted"
     ELSE /\ phase' = "lookup"
          /\ UNCHANGED outcome
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* Finish model lookup. rejectOnAbort stops the flow when the caller aborted.
LookupDone ==
  /\ phase = "lookup"
  /\ IF callerAborted /\ Variant # "LookupNotRaced"
     THEN /\ phase' = "exiting"
          /\ outcome' = "aborted"
          /\ UNCHANGED abortedLookupReachedReady
     ELSE /\ phase' = "ready"
          /\ abortedLookupReachedReady' = (abortedLookupReachedReady \/ callerAborted)
          /\ UNCHANGED outcome
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 chunks, yieldedAfterAbort>>

\* Start the SDK request unless the signal is already aborted.
StartSdkRequest ==
  /\ phase = "ready"
  /\ IF callerAborted /\ Variant # "AllowSdkCallAfterAbort"
     THEN /\ phase' = "exiting"
          /\ outcome' = "aborted"
          /\ UNCHANGED sdkStartedAfterAbort
     ELSE /\ phase' = "pendingCreate"
          /\ sdkStartedAfterAbort' = (sdkStartedAfterAbort \/ callerAborted)
          /\ UNCHANGED outcome
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* The SDK create call settles and yields a stream, unless already aborted.
SdkSettled ==
  /\ phase = "pendingCreate"
  /\ IF callerAborted
     THEN /\ phase' = "exiting"
          /\ outcome' = "aborted"
     ELSE /\ phase' = "streaming"
          /\ UNCHANGED outcome
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* The SDK reports APIUserAbortError during create or stream, even without caller abort.
SdkAbortError ==
  /\ phase \in {"pendingCreate", "streaming"}
  /\ phase' = "exiting"
  /\ outcome' = "aborted"
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* Yield one stream chunk (bounded to two chunks to cover between-chunks abort).
\* abortIfSignalled checks the request signal before each yield.
StreamYield ==
  /\ phase = "streaming"
  /\ chunks < 2
  /\ IF callerAborted /\ Variant # "YieldAfterAbort"
     THEN /\ phase' = "exiting"
          /\ outcome' = "aborted"
          /\ UNCHANGED <<chunks, yieldedAfterAbort>>
     ELSE /\ chunks' = chunks + 1
          /\ yieldedAfterAbort' = (yieldedAfterAbort \/ callerAborted)
          /\ UNCHANGED <<phase, outcome>>
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady>>

\* End the stream loop. The post-loop check converts an aborted end to AbortError.
StreamEnd ==
  /\ phase = "streaming"
  /\ phase' = "exiting"
  /\ outcome' = IF callerAborted /\ Variant # "SilentStreamReturn"
                THEN "aborted"
                ELSE "completed"
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* The consumer abandons the generator early while a stream is in flight.
ConsumerBreak ==
  /\ phase = "streaming"
  /\ phase' = "exiting"
  /\ outcome' = "broke"
  /\ UNCHANGED <<callerAborted, bridgeAttached, teardownAborted, sdkStartedAfterAbort,
                 abortedLookupReachedReady, chunks, yieldedAfterAbort>>

\* The finally block detaches the bridge listener and aborts teardownController.
FinallyCleanup ==
  /\ phase = "exiting"
  /\ phase' = "done"
  /\ bridgeAttached' = (Variant = "BridgeLeak")
  /\ teardownAborted' = (Variant # "NoTeardownAbort")
  /\ UNCHANGED <<callerAborted, sdkStartedAfterAbort, abortedLookupReachedReady,
                 chunks, yieldedAfterAbort, outcome>>

Next ==
  \/ CallerAbort
  \/ StartLookup
  \/ LookupDone
  \/ StartSdkRequest
  \/ SdkSettled
  \/ SdkAbortError
  \/ StreamYield
  \/ StreamEnd
  \/ ConsumerBreak
  \/ FinallyCleanup

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"init", "lookup", "ready", "pendingCreate", "streaming", "exiting", "done"}
  /\ callerAborted \in BOOLEAN
  /\ bridgeAttached \in BOOLEAN
  /\ teardownAborted \in BOOLEAN
  /\ sdkStartedAfterAbort \in BOOLEAN
  /\ abortedLookupReachedReady \in BOOLEAN
  /\ chunks \in 0..2
  /\ yieldedAfterAbort \in BOOLEAN
  /\ outcome \in {"none", "aborted", "completed", "broke"}

NoSdkCallAfterAbort == ~sdkStartedAfterAbort

LookupAbortStopsBeforeSdk == ~abortedLookupReachedReady

NoYieldAfterAbort == ~yieldedAfterAbort

NoSilentReturnAfterAbort == ~(callerAborted /\ outcome = "completed")

BridgeDetachedOnExit == (phase = "done") => ~bridgeAttached

TeardownAbortsInFlight == (phase = "done" /\ outcome = "broke") => teardownAborted
====
