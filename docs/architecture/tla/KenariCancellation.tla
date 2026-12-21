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
\* CancelReachesSdkSignal scopes to the live bridge, not every cancel ever; a cancel after disposal is NoSignalAfterDispose.
\* F3 The listener stays attached on an early consumer return. -> BridgeDetachedOnEarlyReturn.

\* F4 A lookup/build split lets an exit path skip the detach. -> OneTryOneFinally.
\* EXPECTED (before the run): base is clean over a small state space; I do NOT expect a new failure.

\* Configs: KenariCancellation.cfg (Variant = Fixed, all invariants) must pass. Must fail:
\* BufferedChunkPulled.cfg (NoPullAfterCancel), BridgeLeak.cfg (BridgeDetachedOnEarlyReturn),
\* CancelSkipsSignal.cfg (CancelReachesSdkSignal).

\* Adjacency: StreamReadCancellation models the same settlement shape on the Task read path.
\* Ratchet: review fixes 1-6; fixes 2/3/4 added as invariants. Round 2026-12-13 (#2962):
\* added 3 (bridge-before-build rule, cancel-input domain with call arity, exit-kind guard on request work).
\* Round 2026-12-21 guard (#2962): added 1 (cancel-reaches-sdk-signal; the F2 cancel case was mapped to
\* CallerSignalReachesSdk but not enforced, now enforced by CancelReachesSdkSignal). Totals: covered 1, added 7, gap 1.
\* Round 2026-12-21 dispose (#2962): added 1 (no-signal-after-dispose); CancelAfterDispose
\* models the post-disposal cancel and signalAfterDispose makes the step rule checkable.
\* Totals: covered 1, added 8, gap 1.
\* Provenance: the exit kind guard on Cancel moved base from 74 generated and 40
\* distinct to 64 generated and 40 distinct at depth 6. Making the post-disposal
\* cancel explicit restores 74 generated at 45 distinct. That round counterexample
\* was Init, Throw, Cancel with the signal raised, 20 generated, 16 distinct,
\* depth 3. The behaviour is now a reachable state whose outcome is enforced by
\* NoSignalAfterDispose.

\* Cost: about 8 agent minutes. FOUND: base passes (45 states, depth 6); BridgeLeak violates F3 at 30 (depth 5),
\* BufferedChunkPulled violates F1 at 37 (depth 6); CancelSkipsSignal violates F2 at 17 (depth 3);
\* LateCancelSetsSignal violates NoSignalAfterDispose at 16 (depth 3). found vs expected: held.
\* Gate: per config run java -XX:+UseParallelGC -cp C:/tools/tla2tools.jar tlc2.TLC -metadir <tmp> -config <cfg> KenariCancellationMC.tla (Git-bash mount: /c/tools/tla2tools.jar).
\* The committed check.sh carries -noGenerateSpecTE; TLC 2.19 on this box rejects it, so that flag is dropped here.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal, signalAfterDispose

vars == <<cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasInputs, optionsArg, sdkSignal, signalAfterDispose>>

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
  /\ signalAfterDispose = FALSE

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

\* A cancel that arrives after the stream exited. The bridge is already detached, so the
\* merged signal cannot rise; Fixed leaves sdkSignal untouched, the sabotage raises it.

CancelAfterDispose ==
  /\ exitKind # "none"
  /\ ~cancelled
  /\ cancelled' = TRUE
  /\ sdkSignal' = IF Variant = "LateCancelSetsSignal" THEN TRUE ELSE sdkSignal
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
  EarlyReturn \/ FinishStream \/ Throw \/ CancelAfterDispose

\* The disposed-bridge latch. sdkSignal is itself a latch: a pre-exit cancel that reaches the
\* signal leaves it true after the exit, legitimately. The latch rises only when the signal
\* goes false to true while the bridge is already disposed.

DisposeRise == exitKind # "none" /\ ~sdkSignal /\ sdkSignal'

TracedNext == (Next) /\ (signalAfterDispose' = (signalAfterDispose \/ DisposeRise))

Spec == Init /\ [][TracedNext]_vars

TypeOK ==
  /\ cancelled \in BOOLEAN /\ afterCancel \in BOOLEAN /\ lookupDone \in BOOLEAN
  /\ built \in BOOLEAN /\ optionsArg \in BOOLEAN /\ sdkSignal \in BOOLEAN
  /\ listener \in {"none", "attached", "detached"}
  /\ exitKind \in {"none", "normal", "early", "throw"}
  /\ optionsSignal \in {"none", "bridged"}
  /\ hasInputs \in BOOLEAN
  /\ signalAfterDispose \in BOOLEAN

\* F1: no observable (pull or answer report) happens after the caller cancels.
NoPullAfterCancel == ~afterCancel

\* F2: a built request carries the signal and the option arity its inputs require: the linked
\* signal and the options object when inputs exist; the one-argument call when none exist.
CallerSignalReachesSdk == built => (optionsSignal = (IF hasInputs THEN "bridged" ELSE "none") /\ optionsArg = hasInputs)

\* F2 cancel half: while the bridge is live, a cancel with inputs reaches the signal the SDK
\* observes. A cancel after disposal is the scope of NoSignalAfterDispose, not of this rule.
CancelReachesSdkSignal == listener = "attached" /\ cancelled /\ hasInputs => sdkSignal

\* F2 dispose half: the merged signal is not raised after the bridge is disposed.
NoSignalAfterDispose == ~signalAfterDispose

\* F3: an early consumer return detaches the bridge.
BridgeDetachedOnEarlyReturn == exitKind = "early" => listener = "detached"

\* F4: every exit path detaches through the one finally.
OneTryOneFinally == exitKind # "none" => listener = "detached"

====
