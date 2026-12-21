---- MODULE KenariCancellation ----
\* Subsystem: KenariHandler in src/api/providers/kenari.ts. Owner PR #2500 (closes #2499).
\* Kenari dropped caller cancellation and the request timeout; this change wires them through

\* the shared abort helpers.
\* Source: KenariHandler.createMessage bridge + completePrompt mergeAbortSignalAndTimeout.

\* Sink: the SDK request options signal and the stream chunk pull. SDK and iterator are oracles.
\* Not modeled as invariants: review fix 5 (timeout input domain) and fix 6 (failure
\* classification). Fix 5 rule: forward only finite positive timeouts; round fractions up;
\* cap at 2^31-1 ms; 0 or non-finite means no timeout signal. Fix 6 rule: abort and timeout
\* rejections are classified as the provider AbortError, not the raw SDK error.
\* Disclosed gap: hasInputs is one Boolean for the caller signal and the timeout; a build that
\* forwards only one of two present inputs produces the same state as a build that forwards both.
\* F1 A cancelled request still pulls a chunk or reports after the stop. -> NoPullAfterCancel.

\* F2 The cancel does not reach the SDK signal, or the call arity does not match the inputs. -> CancelReachesSdkSignal, CallerSignalReachesSdk.
\* F3 The listener stays attached on an early consumer return. -> BridgeDetachedOnEarlyReturn.

\* F4 A lookup/build split lets an exit path skip the detach. -> OneTryOneFinally.
\* EXPECTED (before the run): base is clean over a small state space; I do NOT expect a new failure.

\* Configs: KenariCancellation.cfg (Variant = Fixed, all invariants) must pass. Must fail:
\* BufferedChunkPulled.cfg (NoPullAfterCancel), BridgeLeak.cfg (BridgeDetachedOnEarlyReturn),
\* CancelSkipsSignal.cfg (CancelReachesSdkSignal).

\* Adjacency: StreamReadCancellation models the same settlement shape on the Task read path.
\* Ratchet: review fixes 1-6; fixes 2/3/4 added as invariants. Round 2026-12-13 (#2962):
\* added 3 (bridge-before-build rule, cancel-input domain with call arity, exit-kind guard on request work).
\* Round 2026-12-21 (#2962): added 1 (cancel-reaches-sdk-signal; the F2 cancel case was mapped to
\* CallerSignalReachesSdk but not enforced, now enforced by CancelReachesSdkSignal). Totals: covered 1, added 7, gap 1.

\* Cost: about 8 agent minutes. FOUND: base passes (40 states, depth 6); BridgeLeak violates F3 at 28 states (depth 5),
\* BufferedChunkPulled violates F1 at 35 states (depth 6); CancelSkipsSignal violates F2 at 9 states (depth 2).
\* sdkSignal is deterministic (cancelled /\ hasInputs); the base count stays 40. found vs expected: held.
\* Gate: check.sh on main carries -noGenerateSpecTE (bot 2fc6e59c22); ran the pre-bot invocation.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal

vars == <<cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

Init ==
  /\ cancelled = FALSE
  /\ afterCancel = FALSE
  /\ listener = "none"
  /\ exitKind = "none"
  /\ lookupDone = FALSE
  /\ built = FALSE
  /\ optionsSignal = "none"
  /\ hasInputs \in {FALSE, TRUE}
  /\ optionsArg = FALSE
  /\ sdkSignal = FALSE

\* The bridge call attaches the caller abort listener.
Bridge ==
  /\ listener = "none"
  /\ listener' = "attached"
  /\ UNCHANGED <<cancelled, afterCancel, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

\* The model lookup runs inside the one try (createMessage).
Lookup ==
  /\ ~lookupDone
  /\ exitKind = "none"
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

\* The bridge attaches before the request is built (#2962). With cancel inputs the merged signal
\* is linked and the options object carries the signal key; with neither input the one-argument
\* call stays valid (#2499) and no options object is passed.

BuildRequest ==
  /\ ~built
  /\ lookupDone
  /\ listener = "attached"
  /\ exitKind = "none"
  /\ built' = TRUE
  /\ optionsSignal' = IF hasInputs THEN "bridged" ELSE "none"
  /\ optionsArg' = hasInputs
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, lookupDone, hasInputs, sdkSignal>>

\* The caller cancels.
Cancel ==
  /\ ~cancelled
  /\ exitKind = "none"
  /\ cancelled' = TRUE
  /\ sdkSignal' = IF Variant = "CancelSkipsSignal" THEN sdkSignal ELSE IF hasInputs THEN TRUE ELSE sdkSignal
  /\ UNCHANGED <<afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg>>

\* Pulling the next chunk. The post-cancel check owns the pull; BufferedChunkPulled
\* drops the check, which is the shape fix 1 names.

PullChunk ==
  /\ built
  /\ exitKind = "none"
  /\ (Variant = "BufferedChunkPulled" \/ ~cancelled)
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

\* Reporting the answer after the caller stopped is the same check shape (F1 clause 2).
ReportAnswer ==
  /\ built
  /\ exitKind = "none"
  /\ (Variant = "BufferedChunkPulled" \/ ~cancelled)
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

\* The consumer returns the stream early. Fixed detaches in the one finally;
\* BridgeLeak skips the detach on this exit.

EarlyReturn ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "early"
  /\ listener' = IF Variant = "BridgeLeak" THEN listener ELSE "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

\* Normal stream end and a throw both exit through the one finally.
FinishStream ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "normal"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

Throw ==
  /\ exitKind = "none"
  /\ exitKind' = "throw"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal>>

Next ==
  Bridge \/ Lookup \/ BuildRequest \/ Cancel \/ PullChunk \/ ReportAnswer \/
  EarlyReturn \/ FinishStream \/ Throw

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cancelled \in BOOLEAN /\ afterCancel \in BOOLEAN /\ lookupDone \in BOOLEAN
  /\ built \in BOOLEAN /\ optionsArg \in BOOLEAN /\ sdkSignal \in BOOLEAN
  /\ listener \in {"none", "attached", "detached"}
  /\ exitKind \in {"none", "normal", "early", "throw"}
  /\ optionsSignal \in {"none", "bridged"}
  /\ hasInputs \in BOOLEAN

\* F1: no observable (pull or answer report) happens after the caller cancels.
NoPullAfterCancel == ~afterCancel

\* F2: a built request carries the signal and the option arity its inputs require: the linked
\* signal and the options object when inputs exist; the one-argument call when none exist.
CallerSignalReachesSdk == built => (optionsSignal = (IF hasInputs THEN "bridged" ELSE "none") /\ optionsArg = hasInputs)

\* F2 cancel half: a cancel with inputs reaches the signal the SDK observes.
CancelReachesSdkSignal == exitKind = "none" /\ cancelled /\ hasInputs => sdkSignal

\* F3: an early consumer return detaches the bridge.
BridgeDetachedOnEarlyReturn == exitKind = "early" => listener = "detached"

\* F4: every exit path detaches through the one finally.
OneTryOneFinally == exitKind # "none" => listener = "detached"

====
