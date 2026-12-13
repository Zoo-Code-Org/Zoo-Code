---- MODULE KenariCancellation ----
\* Subsystem: KenariHandler in src/api/providers/kenari.ts. Owner PR #2500 (closes #2499).
\* Kenari dropped caller cancellation and the request timeout; this change wires them through

\* the shared abort helpers.
\* Source: KenariHandler.createMessage bridge + completePrompt mergeAbortSignalAndTimeout.

\* Sink: the SDK request options signal and the stream chunk pull. SDK and iterator are oracles.
\* Not modeled: review fix 5 (toSdkTimeoutMs input domain) and fix 6 (failure classification);

\* both are rules recorded here, not separate invariants.
\* F1 A cancelled request still pulls a chunk or reports after the stop. -> NoPullAfterCancel.

\* F2 The cancel does not reach the SDK signal; the request runs on. -> CallerSignalReachesSdk.
\* F3 The listener stays attached on an early consumer return. -> BridgeDetachedOnEarlyReturn.

\* F4 A lookup/build split lets an exit path skip the detach. -> OneTryOneFinally.
\* EXPECTED (before the run): base is clean over a small state space; I do NOT expect a new failure.

\* Configs: KenariCancellation.cfg (Variant = Fixed, all four invariants) must pass. Must fail:
\* BufferedChunkPulled.cfg (NoPullAfterCancel), BridgeLeak.cfg (BridgeDetachedOnEarlyReturn).

\* Adjacency: StreamReadCancellation models the same settlement shape on the Task read path.
\* Ratchet: review fixes 1-6; fixes 2/3/4 added as invariants. Covered 1, added 3, gap 0.

\* Cost: about 8 agent minutes. FOUND: base passes (22 states); both variants violate as expected.
\* Gate: check.sh on main carries -noGenerateSpecTE (bot 2fc6e59c22); ran the pre-bot invocation.

EXTENDS Naturals

Variant == "Fixed"

VARIABLES cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal

vars == <<cancelled, afterCancel, listener, exitKind, lookupDone, built, optionsSignal>>

Init ==
  /\ cancelled = FALSE
  /\ afterCancel = FALSE
  /\ listener = "none"
  /\ exitKind = "none"
  /\ lookupDone = FALSE
  /\ built = FALSE
  /\ optionsSignal = "none"

\* The bridge call attaches the caller abort listener.
Bridge ==
  /\ listener = "none"
  /\ listener' = "attached"
  /\ UNCHANGED <<cancelled, afterCancel, exitKind, lookupDone, built, optionsSignal>>

\* The model lookup runs inside the one try (createMessage).
Lookup ==
  /\ ~lookupDone
  /\ lookupDone' = TRUE
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, built, optionsSignal>>

\* The SDK request is built with the linked signal; the merge keeps the bridged signal
\* for every timeout input (fix 5 input-domain rule).

BuildRequest ==
  /\ ~built
  /\ lookupDone
  /\ built' = TRUE
  /\ optionsSignal' = "bridged"
  /\ UNCHANGED <<cancelled, afterCancel, listener, exitKind, lookupDone>>

\* The caller cancels.
Cancel ==
  /\ ~cancelled
  /\ cancelled' = TRUE
  /\ UNCHANGED <<afterCancel, listener, exitKind, lookupDone, built, optionsSignal>>

\* Pulling the next chunk. The post-cancel check owns the pull; BufferedChunkPulled
\* drops the check, which is the shape fix 1 names.

PullChunk ==
  /\ built
  /\ (Variant = "BufferedChunkPulled" \/ ~cancelled)
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal>>

\* Reporting the answer after the caller stopped is the same check shape (F1 clause 2).
ReportAnswer ==
  /\ built
  /\ (Variant = "BufferedChunkPulled" \/ ~cancelled)
  /\ afterCancel' = cancelled
  /\ UNCHANGED <<cancelled, listener, exitKind, lookupDone, built, optionsSignal>>

\* The consumer returns the stream early. Fixed detaches in the one finally;
\* BridgeLeak skips the detach on this exit.

EarlyReturn ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "early"
  /\ listener' = IF Variant = "BridgeLeak" THEN listener ELSE "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal>>

\* Normal stream end and a throw both exit through the one finally.
FinishStream ==
  /\ built
  /\ exitKind = "none"
  /\ exitKind' = "normal"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal>>

Throw ==
  /\ exitKind = "none"
  /\ exitKind' = "throw"
  /\ listener' = "detached"
  /\ UNCHANGED <<cancelled, afterCancel, lookupDone, built, optionsSignal>>

Next ==
  Bridge \/ Lookup \/ BuildRequest \/ Cancel \/ PullChunk \/ ReportAnswer \/
  EarlyReturn \/ FinishStream \/ Throw

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cancelled \in BOOLEAN /\ afterCancel \in BOOLEAN /\ lookupDone \in BOOLEAN
  /\ built \in BOOLEAN
  /\ listener \in {"none", "attached", "detached"}
  /\ exitKind \in {"none", "normal", "early", "throw"}
  /\ optionsSignal \in {"none", "bridged"}

\* F1: no observable (pull or answer report) happens after the caller cancels.
NoPullAfterCancel == ~afterCancel

\* F2: a built request carries the linked signal, so the cancel reaches the SDK.
CallerSignalReachesSdk == built => optionsSignal = "bridged"

\* F3: an early consumer return detaches the bridge.
BridgeDetachedOnEarlyReturn == exitKind = "early" => listener = "detached"

\* F4: every exit path detaches through the one finally.
OneTryOneFinally == exitKind # "none" => listener = "detached"

====
