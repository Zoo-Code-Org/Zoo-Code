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
\* The caller signal and the timeout are separate inputs; a build forwards each present input.
\* CallerSignalReachesSdk checks that forwarding into the merged signal and its arity.
\* F1 A cancelled request still pulls a chunk or reports after the stop. -> NoPullAfterCancel.
\* F1 also bars building the SDK request after a caller cancel. -> NoBuildAfterCancel.
\* F1 timeout rule: a request build or answer report does not happen after timeout expiry. -> NoWorkAfterTimeout.
\* F2 The cancel does not reach the SDK signal, or the call arity does not match the inputs. -> CancelReachesSdkSignal, CallerSignalReachesSdk, TimeoutExpiresRaisesSdk.
\* CancelReachesSdkSignal scopes to the live bridge, not every cancel ever; a cancel after disposal is NoSignalAfterDispose.
\* A timeout expiry raises the merged signal in TimeoutExpires, checked by TimeoutExpiresRaisesSdk.
\* F3 The listener stays attached on an early consumer return. -> BridgeDetachedOnEarlyReturn.
\* F4 A lookup/build split lets an exit path skip the detach. -> OneTryOneFinally.
\* EXPECTED (before the run): base is clean over a small state space; I do NOT expect a new failure.
\* Configs: KenariCancellation.cfg (Variant = Fixed, all invariants) must pass. Must fail:
\* BufferedChunkPulled.cfg (NoPullAfterCancel), StartReadUnguarded.cfg (NoPullAfterCancel),
\* BuildAfterCancel.cfg (NoBuildAfterCancel), ReportAfterTimeout.cfg (NoWorkAfterTimeout),
\* ReportAfterCancel.cfg (NoPullAfterCancel),
\* BridgeLeak.cfg (BridgeDetachedOnEarlyReturn), CancelSkipsSignal.cfg (CancelReachesSdkSignal),
\* LateCancelSetsSignal.cfg (NoSignalAfterDispose), DropsTimeout.cfg (CallerSignalReachesSdk),
\* TimeoutSkipsSignal.cfg (TimeoutExpiresRaisesSdk).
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
\* Round 2026-12-22 second pass (#2962): 1 covered (the must-fail list now names StartReadUnguarded),
\* 1 added (the bridge-detach invariants are scoped to a caller signal). Totals: covered 2, added 9, gap 0.
\* Round 2026-12-22 timeout (#2962): added 1. TimeoutExpires models the self-managed timeout,
\* allowed after the exit; Cancel raises only for a caller signal.
\* NoSignalAfterDispose covers the caller-cancel path only: a timeout rise after dispose is
\* legitimate, since the timer cannot be cleared. Totals: covered 2, added 10, gap 0.
\* Round 2026-12-22 dispose guard (#2962): added 1. CancelAfterDispose now needs a caller signal
\* like Cancel, so the negative control fails only on an intended post-disposal cancel. Totals: covered 2, added 11, gap 0.
\* Round 2026-12-22 post-disposal scope (#2962): no check added; CancelAfterDispose now also needs
\* bridged, set by Bridge, so LateCancelSetsSignal fails only over a bridge that was attached.
\* Round 2026-12-22 timeout raise (#2962): added 1. TimeoutExpiresRaisesSdk requires the merged signal
\* once a forwarded timeout has expired; TimeoutSkipsSignal is its negative control.
\* The header attributed that raise to CallerSignalReachesSdk, which checks forwarding only. Totals: covered 2, added 12, gap 0.
\* Round 2026-12-29 review (#2962): added 3. Guard Lookup and BuildRequest against ~cancelled
\* (NoBuildAfterCancel, BuildAfterCancel). Allow TimeoutExpires from hasTimeout before built and
\* guard BuildRequest and ReportAnswer against ~timeoutExpired (NoWorkAfterTimeout, ReportAfterTimeout).
\* Add ReportAfterCancel to test dropping ~cancelled on ReportAnswer against NoPullAfterCancel.
\* Totals: covered 2, added 15, gap 0.
\* Provenance: the exit kind guard on Cancel moved base from 74 generated and 40
\* distinct to 64 generated and 40 distinct at depth 6. Making the post-disposal
\* cancel explicit restores 74 generated at 45 distinct. That round counterexample
\* was Init, Throw, Cancel with the signal raised, 20 generated, 16 distinct,
\* depth 3. The behaviour is now a reachable state whose outcome is enforced by NoSignalAfterDispose.
\* Requiring bridged moves that trace to Bridge, Throw, CancelAfterDispose, four states at depth 3.

\* Cost: about 12 agent minutes. FOUND: base passes (249 generated, 160 distinct, depth 8);
\* BridgeLeak violates BridgeDetachedOnEarlyReturn (114 generated, 83 distinct, depth 5);
\* BufferedChunkPulled violates NoPullAfterCancel (202 generated, 139 distinct, depth 7);
\* BuildAfterCancel violates NoBuildAfterCancel (138 generated, 86 distinct, depth 5);
\* CancelSkipsSignal violates CancelReachesSdkSignal (36 generated, 31 distinct, depth 3);
\* DropsTimeout violates CallerSignalReachesSdk (61 generated, 48 distinct, depth 4);
\* LateCancelSetsSignal violates NoSignalAfterDispose (74 generated, 57 distinct, depth 4);
\* ReportAfterCancel violates NoPullAfterCancel (163 generated, 110 distinct, depth 6);
\* ReportAfterTimeout violates NoWorkAfterTimeout (150 generated, 104 distinct, depth 6);
\* StartReadUnguarded violates NoPullAfterCancel (162 generated, 110 distinct, depth 6);
\* TimeoutSkipsSignal violates TimeoutExpiresRaisesSdk (10 generated, 10 distinct, depth 2).
\* Counts are for this head; found vs expected: held.

\* Gate: per config run java -XX:+UseParallelGC -cp C:/tools/tla2tools.jar tlc2.TLC -metadir <tmp> -config <cfg> KenariCancellationMC.tla (Git-bash mount: /c/tools/tla2tools.jar).
\* The committed check.sh carries -noGenerateSpecTE; TLC 2.19 on this box rejects it, so that flag is dropped here.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, signalAfterDispose, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout

vars == <<cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, signalAfterDispose, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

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
  /\ timeoutExpired = FALSE
  /\ bridged = FALSE
  /\ builtAfterCancel = FALSE
  /\ afterTimeout = FALSE

\* The bridge call attaches the caller abort listener.
Bridge ==
  /\ listener = "none"
  /\ listener' = "attached"
  /\ bridged' = TRUE
  /\ UNCHANGED <<cancelled, afterCancel, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending, timeoutExpired, builtAfterCancel, afterTimeout>>

\* The model lookup runs inside the one try (createMessage).
Lookup ==
  /\ ~lookupDone
  /\ exitKind = "none"
  /\ (Variant = "BuildAfterCancel" \/ ~cancelled)
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

\* The bridge attaches before the request is built (#2962). With cancel inputs the merged signal
\* is linked and the options object carries the signal key; with neither input the one-argument
\* call stays valid (#2499) and no options object is passed.
BuildRequest ==
  /\ ~built
  /\ lookupDone
  /\ listener = "attached"
  /\ exitKind = "none"
  /\ (Variant = "BuildAfterCancel" \/ ~cancelled)
  /\ ~timeoutExpired
  /\ built' = TRUE
  /\ builtAfterCancel' = cancelled
  /\ afterTimeout' = (afterTimeout \/ timeoutExpired)
  /\ optionsSignal' = IF hasCallerSignal \/ hasTimeout THEN "bridged" ELSE "none"
  /\ optionsArg' = (hasCallerSignal \/ hasTimeout)
  /\ fwdCallerSignal' = hasCallerSignal
  /\ fwdTimeout' = IF Variant = "DropsTimeout" THEN FALSE ELSE hasTimeout
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, lookupDone, hasCallerSignal, hasTimeout, sdkSignal, readPending, timeoutExpired, bridged>>

\* The caller cancels. A caller cancel needs a caller signal; the timeout is a
\* separate source, modeled by TimeoutExpires (#2962).
Cancel ==
  /\ ~cancelled
  /\ hasCallerSignal
  /\ exitKind = "none"
  /\ cancelled' = TRUE
  /\ sdkSignal' = IF Variant = "CancelSkipsSignal" THEN sdkSignal ELSE TRUE
  /\ UNCHANGED <<afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

\* A caller cancel after the stream exited. Like Cancel, it needs a caller signal, and it needs
\* a bridge that was attached (bridged): a cancel with no bridge is not a post-disposal cancel.
CancelAfterDispose ==
  /\ exitKind # "none"
  /\ bridged
  /\ ~cancelled
  /\ hasCallerSignal
  /\ cancelled' = TRUE
  /\ sdkSignal' = IF Variant = "LateCancelSetsSignal" THEN TRUE ELSE sdkSignal
  /\ UNCHANGED <<afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

\* The timeout starts before model lookup and cannot be cleared, so it can expire before built
\* or after exit. A timeout raises the merged signal; the dispose latch skips these rises (#2962).
TimeoutExpires ==
  /\ hasTimeout
  /\ ~timeoutExpired
  /\ timeoutExpired' = TRUE
  /\ sdkSignal' = IF Variant = "TimeoutSkipsSignal" THEN sdkSignal ELSE TRUE
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, readPending, bridged, builtAfterCancel, afterTimeout>>

\* Pulling the next chunk is split into a start and a completion so a cancel can land between
\* them. BufferedChunkPulled lets the completion deliver a chunk after the stop.
StartRead ==
  /\ built
  /\ exitKind = "none"
  /\ ~readPending
  /\ (Variant = "StartReadUnguarded" \/ ~cancelled)
  /\ readPending' = TRUE
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

CompleteRead ==
  /\ built
  /\ exitKind = "none"
  /\ readPending
  /\ readPending' = FALSE
  /\ afterCancel' = IF (Variant = "BufferedChunkPulled" /\ cancelled) THEN TRUE ELSE afterCancel
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

\* Reporting the answer after cancel or timeout is blocked (F1 clause 2).
ReportAnswer ==
  /\ built
  /\ exitKind = "none"
  /\ (Variant = "ReportAfterCancel" \/ ~cancelled)
  /\ (Variant = "ReportAfterTimeout" \/ ~timeoutExpired)
  /\ afterCancel' = (afterCancel \/ cancelled)
  /\ afterTimeout' = (afterTimeout \/ timeoutExpired)
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending, timeoutExpired, bridged, builtAfterCancel>>

\* The consumer returns the stream early. Fixed detaches in the one finally;
\* BridgeLeak skips the detach on this exit.
EarlyReturn ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "early"
  /\ listener' = IF Variant = "BridgeLeak" THEN listener ELSE "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

\* Normal stream end and a throw both exit through the one finally.
FinishStream ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "normal"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

Throw ==
  /\ exitKind = "none"
  /\ exitKind' = "throw"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal, hasCallerSignal, hasTimeout, optionsArg, fwdCallerSignal, fwdTimeout, sdkSignal, readPending, timeoutExpired, bridged, builtAfterCancel, afterTimeout>>

Next ==
  Bridge \/ Lookup \/ BuildRequest \/ Cancel \/ TimeoutExpires \/ StartRead \/ CompleteRead \/ ReportAnswer \/
  EarlyReturn \/ FinishStream \/ Throw \/ CancelAfterDispose

\* The disposed-bridge latch. sdkSignal is itself a latch: a pre-exit cancel that reaches the
\* signal leaves it true after the exit, legitimately. The latch rises only when the signal

\* goes false to true while the bridge is already disposed. A timeout expiry does not latch,
\* because the timer cannot be cleared (#2962).

DisposeRise == exitKind # "none" /\ ~sdkSignal /\ sdkSignal' /\ ~timeoutExpired'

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
  /\ timeoutExpired \in BOOLEAN /\ bridged \in BOOLEAN
  /\ builtAfterCancel \in BOOLEAN /\ afterTimeout \in BOOLEAN

\* F1: no observable (pull or answer report) happens after the caller cancels.
NoPullAfterCancel == ~afterCancel

\* F1 build guard: the SDK request is not built after the caller cancels.
NoBuildAfterCancel == ~builtAfterCancel

\* F1 timeout guard: neither request build nor answer report happens after timeout expiry.
NoWorkAfterTimeout == ~afterTimeout

\* F2: a built request carries the signal and the option arity its inputs require: the linked
\* signal and the options object when inputs exist; the one-argument call when none exist.

CallerSignalReachesSdk == built => (optionsSignal = (IF hasCallerSignal \/ hasTimeout THEN "bridged" ELSE "none") /\ optionsArg = (hasCallerSignal \/ hasTimeout) /\ (hasCallerSignal => fwdCallerSignal) /\ (hasTimeout => fwdTimeout))

\* F2 cancel half: while the bridge is live, a cancel with inputs reaches the signal the SDK
\* observes. A cancel after disposal is the scope of NoSignalAfterDispose, not of this rule.

CancelReachesSdkSignal == listener = "attached" /\ cancelled /\ (hasCallerSignal \/ hasTimeout) => sdkSignal

\* F2 dispose half: a caller cancel does not raise the merged signal after the bridge is
\* disposed. A timeout expiry may raise it, since the timer cannot be cleared (#2962).
NoSignalAfterDispose == ~signalAfterDispose

\* F2 timeout half: a forwarded timeout that has expired has raised the merged signal. The
\* signal is a latch and the timer cannot be cleared, so the rule holds after the exit too.
TimeoutExpiresRaisesSdk == timeoutExpired => sdkSignal

\* F3: an early consumer return detaches the caller listener, when a caller signal exists.
BridgeDetachedOnEarlyReturn == (hasCallerSignal /\ exitKind = "early") => listener = "detached"

\* F4: every exit path detaches the caller listener through the one finally, when a caller signal exists.
OneTryOneFinally == (hasCallerSignal /\ exitKind # "none") => listener = "detached"

====
