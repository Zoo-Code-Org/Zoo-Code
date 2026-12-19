---- MODULE AbortBridge ----
\* Subsystem: bridgeExternalAbortSignal in src/api/providers/utils/abort-signal.ts.
\* Source: the caller's external signal plus one optional onAbort hook.

\* Sinks: the dispose handle handed to the caller, and the per-request controller
\* a provider keeps as its stop-button handle.

\* Modeled: the already-aborted path, the abort-during-request path, the caller's own stop
\* on the supplied controller first, the dispose detach, and one hook that may throw.

\* Oracle: the hook body. The reason value passes through the model unchanged; no provider
\* code is copied here.

\* Expected before the run: TLC finds a hook-before-abort interleaving on the already-aborted
\* path, and a throwing hook dropping dispose there while the live path keeps it.

\* A double run is not expected: the code invokes the hook from one place per path, so a
\* double run has to come from a new interleaving.

\* Failure 1: a hook that throws on the already-aborted path escapes the call, so the caller
\* never receives dispose and cannot detach what it was never handed.

\* Failure 2: the hook runs before the controller aborts, so a hook that inspects the request
\* signal sees a request that has not been cancelled yet.

\* Failure 3: a hook that throws before the controller aborts swallows the abort: the caller
\* believes it cancelled the request and the signal never settles.

\* Failure 4: the hook runs twice for one cancellation, so a provider side effect (abort a
\* client, cancel a token source) fires twice for one stop.

\* Failure 5: dispose does not detach, so a later external abort still reaches this request
\* after the caller cleaned up.

\* Failure 6: the caller stops the supplied controller first, and the later external abort
\* does not run the hook, so the promised provider side effect never happens.

\* Invariant CallerHasDispose is the opposite of Failure 1: the call returns, so the caller
\* holds dispose, whatever the hook did.

\* Invariant HookSeesAbortFirst is the opposite of Failure 2: whenever the hook ran, the
\* request controller was already aborted at that moment.

\* Invariant AbortNotLost is the opposite of Failure 3: while the caller still expects the
\* relay, an external abort leaves the request controller aborted.

\* Invariant HookAtMostOnce is the opposite of Failure 4.

\* Invariant NoAbortAfterDispose is the opposite of Failure 5: once dispose ran, no later
\* external abort reaches the request.

\* Invariant ExternalAbortRunsHook is the opposite of Failure 6: when the listener was still
\* attached as the external signal aborted, the hook ran at least once.

\* Invariants NoHookWithoutExternal and ReturnedIsSupplied: with no external signal the hook
\* never runs and the caller's own controller comes back (broken controller-only branch).

\* Invariant provenance, declared: written from the four inline findings and the two failure
\* paths, after the guard. They state the failure, not the guard; only Variant selects it.

\* Variants: Fixed is the guarded code (a hook error is reported, not propagated); Unfixed
\* is the code before the guard on the already-aborted path, so the throw escapes.

\* NotifyFirst runs the hook before controller.abort(); SwallowAbort runs the hook first and
\* drops its error; DoubleRun runs the hook twice for one cancellation.

\* DetachSkipped returns a dispose that never removes the listener; SkipAfterCallerAbort
\* drops the notify when the controller is already aborted.

\* FOUND, read off the raw TLC output: the gate reports the first violated invariant and TLC
\* stops there, so each row below is that failure.

\* Fixed violates none of the eight invariants over 68 distinct states; those states include
\* the caller-abort action before the external abort.

\* Unfixed violates CallerHasDispose over 22 states: the call does not return on the
\* already-aborted path, so the caller never holds dispose. The live path keeps dispose.

\* NotifyFirst violates HookSeesAbortFirst over 21 states: nothing in the structure forces
\* controller.abort() before the hook; only the statement order does.

\* SwallowAbort violates AbortNotLost over 22 states: the hook runs first, its error is
\* dropped, and the controller abort is dropped with it; that config checks AbortNotLost alone.

\* DoubleRun violates HookAtMostOnce over 33 states; DetachSkipped violates NoAbortAfterDispose
\* over 55 states. Both are injected, not found: a null result, recorded as data.

\* SkipAfterCallerAbort violates ExternalAbortRunsHook over 54 states; injected. The guarded
\* model runs the hook once after a caller-first abort, so the ordering is measured.

\* AbortNotLost holds in Fixed: with the guard, a hook error cannot swallow the abort.

\* Cost: wall clock 6.352542464 s total, the start/stop stamps around the seven java
\* invocations; one invocation per config, seven configs.

\* Review: PR 2626 round 2 (edelauna), four inline findings (covered 4, added 0, gap 0),
\* each mapped to an invariant and one focused test in abort-signal.spec.ts.

\* Findings: 4690260914 (should the bridge catch an onAbort error), 4690260919 (tests for a
\* throwing hook on both paths).

\* 4690260925 (record the request signal inside the hook), 4690260930 (controller-only branch).

\* Round 3 (separate code review and CodeRabbit): reason passthrough is covered by a test, and
\* the JSDoc states the reason asymmetry.

\* The caller-aborts-first interleaving is modeled by CallerAbort, measured by
\* ExternalAbortRunsHook, and pinned by a test that the hook still runs once.

EXTENDS Naturals, TLC
Variant == "Fixed"
VARIABLES scenario, supplied, hookOutcome, externalAborted, ctrlAborted,
          attached, returned, hookRan, hookSawAborted, returnedController,
          disposeCalled, abortAfterDispose, attachedAtExternalAbort

vars == <<scenario, supplied, hookOutcome, externalAborted, ctrlAborted,
              attached, returned, hookRan, hookSawAborted, returnedController,
              disposeCalled, abortAfterDispose, attachedAtExternalAbort>>

Scenarios == {"None", "Live", "PreAborted"}
Supplied == {"Mine", "Provided"}
Outcomes == {"Ok", "Throws"}

\* HookEarly is the sabotaged order; HookEscapes is a hook error the code lets
\* destroy the call instead of reporting it.
HookEarly == Variant = "NotifyFirst" \/ Variant = "SwallowAbort"
HookEscapes == hookOutcome = "Throws" /\ (Variant = "Unfixed" \/ Variant = "SwallowAbort")

Init ==
    /\ scenario \in Scenarios
    /\ supplied \in Supplied
    /\ hookOutcome \in Outcomes
    /\ externalAborted = (scenario = "PreAborted")
    /\ ctrlAborted = FALSE
    /\ attached = FALSE
    /\ returned = FALSE
    /\ hookRan = 0
    /\ hookSawAborted = FALSE
    /\ returnedController = "None"
    /\ disposeCalled = FALSE
    /\ abortAfterDispose = FALSE
    /\ attachedAtExternalAbort = FALSE

\* The call itself. The already-aborted path aborts the controller first, then runs the hook;
\* the live path attaches a once-listener and returns at once, before any hook can run.
CallBridge ==
    /\ returned = FALSE
    /\ returnedController' = supplied
    /\ IF scenario = "None"
        THEN /\ returned' = TRUE
              /\ attached' = FALSE
              /\ ctrlAborted' = FALSE
              /\ hookRan' = 0
              /\ hookSawAborted' = FALSE
              /\ attachedAtExternalAbort' = FALSE
        ELSE IF scenario = "PreAborted"
             THEN /\ IF HookEarly
                   THEN /\ attached' = FALSE
                        /\ hookRan' = hookRan + 1
                        /\ hookSawAborted' = ctrlAborted
                        /\ attachedAtExternalAbort' = FALSE
                        /\ ctrlAborted' = (IF HookEscapes THEN ctrlAborted ELSE TRUE)
                        /\ returned' = (IF HookEscapes THEN FALSE ELSE TRUE)
                   ELSE /\ ctrlAborted' = TRUE
                        /\ attached' = FALSE
                        /\ hookRan' = hookRan + 1
                        /\ hookSawAborted' = TRUE
                        /\ attachedAtExternalAbort' = FALSE
                        /\ returned' = (IF HookEscapes THEN FALSE ELSE TRUE)
             ELSE /\ returned' = TRUE
                   /\ attached' = TRUE
                   /\ ctrlAborted' = FALSE
                   /\ hookRan' = 0
                   /\ hookSawAborted' = FALSE
                   /\ attachedAtExternalAbort' = FALSE

\* The external signal aborts. A still-attached once-listener aborts the controller
\* and runs the hook; after a real detach the same abort reaches nothing at all.
ExternalAbort ==
    /\ scenario # "None"
    /\ ~externalAborted
    /\ externalAborted' = TRUE
    /\ IF attached
        THEN /\ ctrlAborted' = TRUE
              /\ hookRan' = hookRan + (IF Variant = "DoubleRun" THEN 2 ELSE IF Variant = "SkipAfterCallerAbort" /\ ctrlAborted THEN 0 ELSE 1)
              /\ hookSawAborted' = (IF Variant = "NotifyFirst" THEN FALSE ELSE TRUE)
              /\ attached' = FALSE
              /\ abortAfterDispose' = disposeCalled
              /\ attachedAtExternalAbort' = TRUE
        ELSE /\ UNCHANGED <<ctrlAborted, hookRan, hookSawAborted, attached>>
              /\ abortAfterDispose' = FALSE
              /\ attachedAtExternalAbort' = FALSE

\* The caller stops its own request through the controller it was handed, before any external
\* abort. The hook does not run here; a later external abort still runs it once.
CallerAbort ==
    /\ returned = TRUE
    /\ ~ctrlAborted
    /\ ctrlAborted' = TRUE
    /\ UNCHANGED <<scenario, supplied, hookOutcome, externalAborted, attached,
                    returned, hookRan, hookSawAborted, returnedController,
                    disposeCalled, abortAfterDispose, attachedAtExternalAbort>>

\* The caller ends the request and uses the handle it was handed.
Dispose ==
    /\ returned = TRUE
    /\ ~disposeCalled
    /\ disposeCalled' = TRUE
    /\ attached' = (IF Variant = "DetachSkipped" THEN attached ELSE FALSE)

\* TLC requires every variable to be decided in each step, so each action states the
\* ones it deliberately leaves alone instead of leaving them open.
CallBridgeStable ==
    CallBridge /\ UNCHANGED <<scenario, supplied, hookOutcome, externalAborted,
                        disposeCalled, abortAfterDispose>>

ExternalAbortStable ==
    ExternalAbort /\ UNCHANGED <<scenario, supplied, hookOutcome, returned,
                         returnedController, disposeCalled>>

DisposeStable ==
    Dispose /\ UNCHANGED <<scenario, supplied, hookOutcome, externalAborted,
                     ctrlAborted, returned, hookRan, hookSawAborted,
                     returnedController, abortAfterDispose, attachedAtExternalAbort>>

CallerAbortStable ==
    CallerAbort

\* Nothing. Once the caller disposed and no further abort arrives, nothing is left
\* to do, so the model lets the behavior stop instead of reporting a dead end.
Nothing == UNCHANGED(vars)

Next ==
    /\ IF returned = FALSE
        THEN CallBridgeStable
        ELSE ExternalAbortStable \/ CallerAbortStable \/ DisposeStable \/ Nothing

Spec == Init /\ [][Next]_vars

\* returnedController is still "None" exactly while the call has not happened yet,
\* so the invariant does not claim a caller holds a handle it was never given.
CallerHasDispose == IF returnedController = "None" THEN TRUE ELSE returned

HookSeesAbortFirst == hookRan = 0 \/ hookSawAborted

\* Precondition first (the same rule the other three invariants need): before the call exists
\* there is no relay for an abort to travel along, and after dispose the caller expects none.
AbortNotLost ==
    IF returnedController = "None" THEN TRUE
    ELSE IF disposeCalled THEN TRUE
         ELSE ~externalAborted \/ ctrlAborted

HookAtMostOnce == hookRan <= 1

NoAbortAfterDispose == ~(disposeCalled /\ abortAfterDispose)

NoHookWithoutExternal == scenario # "None" \/ hookRan = 0

\* Same precondition as CallerHasDispose: before the call there is no returned handle to compare.
ReturnedIsSupplied ==
    IF returnedController = "None"
    THEN TRUE
    ELSE returnedController = supplied

\* ExternalAbortRunsHook is the opposite of Failure 6: when the listener was still
\* attached as the external signal aborted, the hook ran at least once.
ExternalAbortRunsHook == ~attachedAtExternalAbort \/ hookRan >= 1

====
