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
\* The caller signal and the timeout are separate inputs; a build forwards each present input, and
\* CallerSignalReachesSdk checks each one reaches the bridged signal.
\* F1 A cancelled request still pulls a chunk or reports after the stop. -> NoPullAfterCancel.

\* F2 The cancel does not reach the SDK signal, or the call arity does not match the inputs. -> CancelReachesSdkSignal, CallerSignalReachesSdk.
\* CancelReachesSdkSignal scopes to the live bridge, not every cancel ever; a cancel after disposal is NoSignalAfterDispose.
\* F3 The listener stays attached on an early consumer return. -> BridgeDetachedOnEarlyReturn.

\* F4 A lookup/build split lets an exit path skip the detach. -> OneTryOneFinally.
\* EXPECTED (before the run): base is clean over a small state space; I do NOT expect a new failure.

\* Configs: KenariCancellation.cfg (Variant = Fixed, all invariants) must pass. Must fail:
\* BufferedChunkPulled.cfg (NoPullAfterCancel), BridgeLeak.cfg (BridgeDetachedOnEarlyReturn),
\* CancelSkipsSignal.cfg (CancelReachesSdkSignal), LateCancelSetsSignal.cfg (NoSignalAfterDispose),
\* DropsTimeout.cfg (CallerSignalReachesSdk).

\* Adjacency: StreamReadCancellation models the same settlement shape on the Task read path.
\* Ratchet: review fixes 1-6; fixes 2/3/4 added as invariants. Round 2026-12-13 (#2962):
\* added 3 (bridge-before-build rule, cancel-input domain with call arity, exit-kind guard on request work).
\* Round 2026-12-21 guard (#2962): added 1 (cancel-reaches-sdk-signal; the F2 cancel case was mapped to
\* CallerSignalReachesSdk but not enforced, now enforced by CancelReachesSdkSignal). Totals: covered 1, added 7, gap 1.
\* Round 2026-12-21 dispose (#2962): added 1 (no-signal-after-dispose); CancelAfterDispose
\* models the post-disposal cancel and signalAfterDispose makes the step rule checkable.
\* Totals: covered 1, added 8, gap 1.
\* Round 2026-12-21 inputs (#2962): split hasInputs into hasCallerSignal and hasTimeout with per-input
\* forwarding flags; split PullChunk into StartRead and CompleteRead; close the merge gap.
\* CallerSignalReachesSdk and CancelReachesSdkSignal refined to range over both inputs. Totals: covered 1, added 8, gap 0.
\* Round 2026-12-22 (#2962): guard StartRead against a post-cancel read start; narrow
\* BufferedChunkPulled to the read side (CompleteRead) only; add the StartReadUnguarded
\* variant that drops the guard and must fail NoPullAfterCancel. Totals: covered 1, added 8, gap 0.
\* Provenance: the exit kind guard on Cancel moved base from 74 generated and 40
\* distinct to 64 generated and 40 distinct at depth 6. Making the post-disposal
\* cancel explicit restores 74 generated at 45 distinct. That round counterexample
\* was Init, Throw, Cancel with the signal raised, 20 generated, 16 distinct,
\* depth 3. The behaviour is now a reachable state whose outcome is enforced by
\* NoSignalAfterDispose.

\* Cost: about 12 agent minutes. FOUND: base passes (136 states, depth 7); BridgeLeak violates F3 at 61 (depth 5),
\* BufferedChunkPulled violates F1 at 116 (depth 7); StartReadUnguarded violates F1 at 79 (depth 6);
\* CancelSkipsSignal violates F2 at 27 (depth 3); LateCancelSetsSignal violates NoSignalAfterDispose at 26 (depth 3);
\* DropsTimeout violates CallerSignalReachesSdk at 47 (depth 4). found vs expected: held.
\* Gate: per config run java -XX:+UseParallelGC -cp C:/tools/tla2tools.jar tlc2.TLC -metadir <tmp> -config <cfg> KenariCancellationMC.tla (Git-bash mount: /c/tools/tla2tools.jar).
\* The committed check.sh carries -noGenerateSpecTE; TLC 2.19 on this box rejects it, so that flag is dropped here.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, signalAfterDispose, readPending

vars == <<cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, signalAfterDispose, readPending>>

Init ==
  /\ cancelled = FALSE
  /\ afterCancel = FALSE
  /\ listener = "none"
  /\ exitKind = "none"
  /\ lookupDone = FALSE
  /\ built = FALSE
  /\ optionsSignal = "none"
  /\ hasCallerSignal \in {FALSE, TRUE}
  /\ hasTimeout \in {FALSE, TRUE}
  /\ optionsArg = FALSE
  /\ fwdCallerSignal = FALSE
  /\ fwdTimeout = FALSE
  /\ sdkSignal = FALSE
  /\ signalAfterDispose = FALSE
  /\ readPending = FALSE

\* The bridge call attaches the caller abort listener.
Bridge ==
  /\ listener = "none"
  /\ listener' = "attached"
  /\ UNCHANGED <<cancelled, afterCancel, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending>>

\* The model lookup runs inside the one try (createMessage).
Lookup ==
  /\ ~lookupDone
  /\ exitKind = "none"
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending>>

\* The bridge attaches before the request is built (#2962). With cancel inputs the merged signal
\* is linked and the options object carries the signal key; with neither input the one-argument
\* call stays valid (#2499) and no options object is passed.

BuildRequest ==
  /\ ~built
  /\ lookupDone
  /\ listener = "attached"
  /\ exitKind = "none"
  /\ built' = TRUE
  /\ optionsSignal' = IF hasCallerSignal \/ hasTimeout THEN "bridged" ELSE "none"
  /\ optionsArg' = (hasCallerSignal \/ hasTimeout)
  /\ fwdCallerSignal' = hasCallerSignal
  /\ fwdTimeout' = IF Variant = "DropsTimeout" THEN FALSE ELSE hasTimeout
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, lookupDone, hasCallerSignal, hasTimeout, sdkSignal, readPending>>

\* The caller cancels.
Cancel ==
  /\ ~cancelled
  /\ exitKind = "none"
  /\ cancelled' = TRUE
  /\ sdkSignal' = IF Variant = "CancelSkipsSignal" THEN sdkSignal ELSE IF hasCallerSignal \/ hasTimeout THEN TRUE ELSE sdkSignal
  /\ UNCHANGED <<afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, readPending>>

\* A cancel that arrives after the stream exited. The bridge is already detached, so the
\* merged signal cannot rise; Fixed leaves sdkSignal untouched, the sabotage raises it.

CancelAfterDispose ==
  /\ exitKind # "none"
  /\ ~cancelled
  /\ cancelled' = TRUE
  /\ sdkSignal' = IF Variant = "LateCancelSetsSignal" THEN TRUE ELSE sdkSignal
  /\ UNCHANGED <<afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, readPending>>

\* Pulling the next chunk is split into a start and a completion so a cancel can land between
\* them. BufferedChunkPulled lets the completion deliver a chunk after the stop.

StartRead ==
  /\ built
  /\ exitKind = "none"
  /\ ~readPending
  /\ (Variant = "StartReadUnguarded" \/ ~cancelled)
  /\ readPending' = TRUE
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal>>

CompleteRead ==
  /\ built
  /\ exitKind = "none"
  /\ readPending
  /\ readPending' = FALSE
  /\ afterCancel' = IF (Variant = "BufferedChunkPulled" /\ cancelled) THEN TRUE ELSE afterCancel
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal>>

\* Reporting the answer after the caller stopped is the same check shape (F1 clause 2).
ReportAnswer ==
  /\ built
  /\ exitKind = "none"
  /\ ~cancelled
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending>>

\* The consumer returns the stream early. Fixed detaches in the one finally;
\* BridgeLeak skips the detach on this exit.

EarlyReturn ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "early"
  /\ listener' = IF Variant = "BridgeLeak" THEN listener ELSE "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending>>

\* Normal stream end and a throw both exit through the one finally.
FinishStream ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "normal"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending>>

Throw ==
  /\ exitKind = "none"
  /\ exitKind' = "throw"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending>>

Next ==
  Bridge \/ Lookup \/ BuildRequest \/ Cancel \/ StartRead \/ CompleteRead \/ ReportAnswer \/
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
  /\ hasCallerSignal \in BOOLEAN /\ hasTimeout \in BOOLEAN
  /\ fwdCallerSignal \in BOOLEAN /\ fwdTimeout \in BOOLEAN /\ readPending \in BOOLEAN
  /\ signalAfterDispose \in BOOLEAN

\* F1: no observable (pull or answer report) happens after the caller cancels.
NoPullAfterCancel == ~afterCancel

\* F2: a built request carries the signal and the option arity its inputs require: the linked
\* signal and the options object when inputs exist; the one-argument call when none exist.
CallerSignalReachesSdk == built => (optionsSignal = (IF hasCallerSignal \/ hasTimeout THEN "bridged" ELSE "none") /\ optionsArg = (hasCallerSignal \/ hasTimeout) /\ (hasCallerSignal => fwdCallerSignal) /\ (hasTimeout => fwdTimeout))

\* F2 cancel half: while the bridge is live, a cancel with inputs reaches the signal the SDK
\* observes. A cancel after disposal is the scope of NoSignalAfterDispose, not of this rule.
CancelReachesSdkSignal == listener = "attached" /\ cancelled /\ (hasCallerSignal \/ hasTimeout) => sdkSignal

\* F2 dispose half: the merged signal is not raised after the bridge is disposed.
NoSignalAfterDispose == ~signalAfterDispose

\* F3: an early consumer return detaches the bridge.
BridgeDetachedOnEarlyReturn == exitKind = "early" => listener = "detached"

\* F4: every exit path detaches through the one finally.
OneTryOneFinally == exitKind # "none" => listener = "detached"

====