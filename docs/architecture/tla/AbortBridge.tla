---- MODULE AbortBridge ----
\* Authoritative copy: PR #2960 owns AbortBridge.tla, AbortBridgeMC.tla, and AbortBridge*.cfg.
\* PR #2626 dropped its older duplicate AbortBridge* files in commit 299abf266.
\* Subsystem: bridgeExternalAbortSignal in src/api/providers/utils/abort-signal.ts.
\* Source: the caller's external signal. The onAbort hook is planned (see Interface).
\* Sinks: the dispose handle handed to the caller, and the per-request controller.
\* Modeled: pre-aborted path, live path, caller abort before external abort, dispose
\* detach, and one hook that may throw.
\* Oracle: the hook body. Reason state is not modeled; reason passthrough lands with migration.
\* Expected before run: TLC finds hook-before-abort on the pre-aborted path, and a throwing
\* hook dropping dispose there while the live path keeps it. A double run is not expected
\* because the code calls the hook from one place per path.
\* Failure 1: a throwing hook on the pre-aborted path escapes; caller never receives dispose.
\* Failure 2: the hook runs before controller.abort(), so the request looks uncancelled.
\* Failure 3: a throwing hook before controller.abort() swallows the abort.
\* Failure 4: the hook runs twice for one cancellation.
\* Failure 5: dispose does not detach, so a later external abort reaches the request.
\* Failure 6: caller stops the supplied controller first, and the later external abort skips the hook.
\* Invariants (opposite of each failure):
\* CallerHasDispose (F1): the call returns, so the caller holds dispose even if the hook throws.
\* HookSeesAbortFirst (F2): whenever the hook ran, the controller was already aborted.
\* AbortNotLost (F3): while the relay is active, an external abort aborts the controller.
\* HookAtMostOnce (F4): hookRan <= 1.
\* NoAbortAfterDispose (F5): after dispose runs, no later external abort reaches the request.
\* ExternalAbortRunsHook (F6): if attached at external abort, the hook ran at least once.
\* NoHookWithoutExternal / ReturnedIsSupplied: with no external signal, hook never runs and
\* the caller's own controller comes back.
\* PreAbortedRunsHook: on the pre-aborted path after the call starts, the hook ran at least once.
\* Invariant provenance: written from the four inline findings and failure paths after the guard.
\* Variants: Fixed is guarded (hook errors are reported, not propagated). Unfixed lets the
\* pre-aborted throw escape. NotifyFirst runs hook before abort. SwallowAbort runs hook first
\* and drops its error. DoubleRun calls hook twice. DetachSkipped leaves the listener attached.
\* SkipAfterCallerAbort skips notify when controller is already aborted.
\* PreAbortedSkipsHook skips the hook on the pre-aborted path to verify PreAbortedRunsHook.
\* FOUND (raw TLC output; TLC stops at the first violated invariant per config):
\* AbortBridge.cfg (Fixed): passes all 9 invariants over 68 distinct states (140 generated, exit 0).
\* AbortBridge.Unfixed.cfg: violates CallerHasDispose over 22 distinct states (exit 12).
\* AbortBridge.NotifyFirst.cfg: violates HookSeesAbortFirst over 21 distinct states (exit 12).
\* AbortBridge.SwallowAbort.cfg: violates AbortNotLost over 22 distinct states (exit 12, AbortNotLost only).
\* AbortBridge.DoubleRun.cfg: violates HookAtMostOnce over 33 distinct states (exit 12, injected).
\* AbortBridge.DetachSkipped.cfg: violates NoAbortAfterDispose over 55 distinct states (exit 12, injected).
\* AbortBridge.SkipAfterCallerAbort.cfg: violates ExternalAbortRunsHook over 54 distinct states (exit 12, injected).
\* AbortBridge.PreAbortedSkipsHook.cfg: violates PreAbortedRunsHook over 21 distinct states (exit 12, injected).
\* Cost: 6.6 s wall clock across 8 java invocations (one per config; PreAbortedSkipsHook 0.8 s).
\* Previous run (7 configs, 8 invariants): 6.352542464 s total wall clock.
\* Interface: at this head bridgeExternalAbortSignal takes only the external signal (no onAbort
\* hook or supplied controller). The hook and supplied controller belong to PR #2626 (open,
\* unmerged); migration PRs #2628-#2633 extend this spec further.
\* Invariants that apply to the current function: CallerHasDispose, NoAbortAfterDispose,
\* NoHookWithoutExternal. The hook, controller, and hook-order invariants describe the planned
\* interface only; a pass here does not show the current function meets them.
\* Review: PR 2626 round 2, four inline findings (4690260914, 4690260919, 4690260925,
\* 4690260930), covered 4, added 0, gap 0. Round 3: reason passthrough lands with migration.
\* Test evidence: abort-signal.spec.ts covers the current signal-only bridge (absent signal,
\* pre-aborted, forwarding, disposal). Hook tests land with PR #2626; caller-first abort test
\* lands with migration.
\* Ratchet round 2026-12-13 (#2960): 2 header findings; gap 2 (fixed by header correction).
\* Totals: covered 4, added 0, gap 2.
\* Round 2026-12-22 (#2960): 3 findings, 3 covered (reason claim removed; live-path fault
\* applied; early-hook controller state recorded). Totals: covered 7, added 0, gap 2.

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
                        /\ hookRan' = (IF Variant = "PreAbortedSkipsHook" THEN hookRan ELSE hookRan + 1)
                        /\ hookSawAborted' = (IF Variant = "PreAbortedSkipsHook" THEN hookSawAborted ELSE TRUE)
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
        THEN /\ ctrlAborted' = (IF HookEarly /\ HookEscapes THEN ctrlAborted ELSE TRUE)
              /\ hookRan' = hookRan + (IF Variant = "DoubleRun" THEN 2 ELSE IF Variant = "SkipAfterCallerAbort" /\ ctrlAborted THEN 0 ELSE 1)
              /\ hookSawAborted' = (IF HookEarly THEN ctrlAborted ELSE TRUE)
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

\* PreAbortedRunsHook checks that the hook runs at least once on the pre-aborted path.
PreAbortedRunsHook ==
    (scenario = "PreAborted" /\ returnedController # "None") => hookRan >= 1

====
