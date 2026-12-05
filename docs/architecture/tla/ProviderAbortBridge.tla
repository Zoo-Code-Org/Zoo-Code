---- MODULE ProviderAbortBridge ----
\* Source: completePrompt builds the signal it hands the SDK for one request.
\* Sink: the abort listener attached to the caller signal for that request.
\* Failure: a settled request leaves a hold on the caller signal, so a task that
\* reuses one controller pays a retained controller per completed request.
\* Invariant: NoCallerHoldAfterSettle.
\* Failure: the bridge is released before the request settles, so an abort that
\* arrives while the request is open has nothing left to carry it. Invariant:
\* NoStrandedAbort.
\* Expected before the run: the unbridged shape fails NoCallerHoldAfterSettle
\* after one settled request, because its listener rides on the caller signal and
\* nothing removes it; the never-dispose shape fails the same invariant; the
\* early-dispose shape fails NoStrandedAbort; the fixed shape holds both.
\* Actual findings after the run, over all four configs: the plain config holds both
\* invariants (14 states generated, 10 distinct states). Leak and NoDispose each
\* fail NoCallerHoldAfterSettle along Init then Start then Settle (4 states).
\* EarlyDispose fails NoStrandedAbort along Init then Start then EarlyDispose then
\* Abort (9 states generated, 8 distinct). The fixed shape is a null result: no
\* failure beyond the two the invariants were written for. A null result is data.
\* The first run found a bug in the spec, not in the code: the action line that
\* assigns stranded' reads stranded' = stranded \/ (...), and that parses as
\* (stranded' = stranded) \/ (...), because = binds tighter than \/, so Abort
\* left stranded unassigned and TLC reported "Successor state is not
\* completely specified by action Abort". The plain config looked like a pass only
\* because DisposesEarly is FALSE in the fixed shape, so the second disjunct was
\* always false. The disjunction is parenthesised now and all four configs were
\* re-run; the numbers above are from the re-run.
\* Toolchain: this Windows install has no java - where java exits 1 and java
\* -version reports "is not recognized as an internal or external command". WSL
\* ships OpenJDK 21.0.13.1, so the runs went through bash against tla2tools.jar
\* 2.19 of 08 August 2024, sha256
\* 936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88, downloaded
\* into a scratch directory; the jar is not committed and no javac ships in WSL.
\* check.sh still needs java plus TLA_JAR, and no workflow runs check.sh, so on a
\* Windows-only box the gate stays unrunnable; reproduce with TLA_JAR=<jar path>
\* ./check.sh ProviderAbortBridge under any shell that has a JVM.
\* Cost: about 12 agent minutes to write, about 8 more to locate a JVM, fetch the
\* jar and run the four configs; the four checks themselves took seconds.
\* Review counts for this spec: 0 covered, 1 added, 0 gap. The added row is PR
\* #1311 thread 4773886064, which asks for a request-local signal disposed in the
\* request finally. Stance caveat, recorded honestly: this first version was
\* written after the fix had landed, so the invariants could not be drafted before
\* reading the fix. That is why the row counts as added and not covered.
\* Replay on the real code: openai.ts completePrompt passes the output of
\* mergeAbortSignalAndTimeout to the SDK, and without a bridge and without a
\* usable timeout that output is the caller signal itself. The installed openai
\* client.mjs attaches a listener per attempt inside fetchWithTimeout, at :351, in
\* a file that contains no removeEventListener. That hold is what NoCallerHold-
\* AfterSettle models; the two in-flight rows model the stranded half.
\* The tests that mirror these invariants are the request-local rows and the two
\* in-flight rows in api/providers/__tests__/openai.spec.ts.
\* Scope, stated so a reader does not over-read it: one prompt at a time, as the
\* sibling StreamReadCancellation does. Concurrent prompts, SDK retries and the
\* createMessage generator-abandon path are outside this model. The model also
\* counts holds rather than garbage collection: it says nothing about whether the
\* runtime frees an unreachable signal.
EXTENDS Naturals

\* Bridged == TRUE is the fixed shape: the SDK gets a request-local signal, and
\* the caller signal only carries the bridge listener, which the request finally
\* releases. Bridged == FALSE is the shape the review thread flagged: the caller
\* signal is handed to the SDK and every attempt leaves a listener on it.
Bridged == TRUE
DisposesOnSettle == TRUE
DisposesEarly == FALSE

\* callerHolds counts what still pins the caller signal: the bridge listener while
\* it is attached, or, in the unbridged shape, one SDK listener per request.
VARIABLES requests, inFlight, callerHolds, bridgeAttached, aborted, stranded

vars == <<requests, inFlight, callerHolds, bridgeAttached, aborted, stranded>>

TypeOK ==
  /\ requests \in 0..2
  /\ inFlight \in BOOLEAN
  /\ callerHolds \in 0..2
  /\ bridgeAttached \in BOOLEAN
  /\ aborted \in BOOLEAN
  /\ stranded \in BOOLEAN

Init ==
  /\ requests = 0
  /\ inFlight = FALSE
  /\ callerHolds = 0
  /\ bridgeAttached = FALSE
  /\ aborted = FALSE
  /\ stranded = FALSE

\* Whichever signal the SDK is handed, its attempt listener lands on that signal.
\* In the bridged shape the hold on the caller signal is the bridge listener
\* instead, and it is one per request rather than one per attempt.
Start ==
  /\ ~inFlight
  /\ requests < 2
  /\ requests' = requests + 1
  /\ inFlight' = TRUE
  /\ bridgeAttached' = Bridged
  /\ callerHolds' = callerHolds + 1
  /\ UNCHANGED <<aborted, stranded>>

\* Sabotage shape, driven by DisposesEarly: the bridge is released while the
\* request is still open.
EarlyDispose ==
  /\ inFlight
  /\ DisposesEarly
  /\ bridgeAttached
  /\ bridgeAttached' = FALSE
  /\ callerHolds' = callerHolds - 1
  /\ UNCHANGED <<requests, inFlight, aborted, stranded>>

\* The attempt settles. The SDK never removes the listener it attached; only the
\* bridge releases its hold on the caller signal, and only when it disposes.
Settle ==
  /\ inFlight
  /\ inFlight' = FALSE
  /\ bridgeAttached' = IF DisposesOnSettle /\ ~DisposesEarly THEN FALSE ELSE bridgeAttached
  /\ callerHolds' =
      IF DisposesOnSettle /\ ~DisposesEarly /\ bridgeAttached
      THEN callerHolds - 1
      ELSE callerHolds
  /\ UNCHANGED <<requests, aborted, stranded>>

\* An abort arrives. It still reaches the open request while the bridge is
\* attached, or when there is no bridge at all; it is stranded only when a bridge
\* existed and has already been released.
Abort ==
  /\ ~aborted
  /\ aborted' = TRUE
  /\ stranded' = (stranded \/ (inFlight /\ DisposesEarly /\ ~bridgeAttached))
  /\ UNCHANGED <<requests, inFlight, callerHolds, bridgeAttached>>

Next == Start \/ EarlyDispose \/ Settle \/ Abort

Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(Settle)

\* Opposite of "a settled request leaves a hold on the caller signal".
NoCallerHoldAfterSettle == ~inFlight => callerHolds = 0

\* Opposite of "an abort that arrives during an open request is stranded by a
\* dispose that ran too early".
NoStrandedAbort == ~stranded
====
