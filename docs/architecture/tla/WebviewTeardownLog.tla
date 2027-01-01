-------------------------- MODULE WebviewTeardownLog --------------------------
(* Sources: React dev caught-error logging, ErrorBoundary componentDidCatch, and jsdom reportException.
Sinks: vitest worker RPC onUserConsoleLog, then worker teardown and process exit.
Failure: a test logs through the worker RPC after teardown starts the close,
vitest reports EnvironmentTeardownError, and the leg exits 1 with a green suite. *)
(* Expectation before the run: TLC finds the late-log order on the unfixed model.
The fix gates the sink: jsdom logs only when a window error handler prevents
default. The test drains the deferred console.error before it restores mocks. *)
(* Model: one expected caught error per test file. The worker RPC is the oracle.
A log sent before close completes. A log sent at close fails the leg.
The sink gate still lets the deferred console.error flush late.
Only the drain (flush before restore and before file end) clears it in time.
So FlushLog models the undrained path; Drain models the test-awaited flush. *)
(* Invariants: NoFailedLog - no log reaches a closing RPC.
NoLogAfterClose - teardown never meets a pending user console log. *)
(* Results: base pass, five states. Each sabotage fails, six states at first violation.
Cost: four configs, one agent. *)
(* Review ratchet: covered 0, added 0, gap 0. No review round yet. *)
EXTENDS Naturals
CONSTANTS SinkGated, TestDrains
VARIABLES phase, pending, failed
vars == <<phase, pending, failed>>
TypeOK == phase \in {"open", "closing", "closed"}
        /\ pending \in BOOLEAN
        /\ failed \in BOOLEAN
Init == phase = "open" /\ pending = FALSE /\ failed = FALSE
LogPending == phase = "open"
            /\ pending' = TRUE
            /\ UNCHANGED <<phase, failed>>
FlushLog == pending
          /\ phase = "open"
          /\ ~TestDrains
          /\ pending' = FALSE
          /\ UNCHANGED <<phase, failed>>
Close == phase = "open"
         /\ phase' = "closing"
         /\ UNCHANGED <<pending, failed>>
CloseDoneGated == phase = "closing"
                /\ ~pending
                /\ phase' = "closed"
                /\ UNCHANGED <<pending, failed>>
CloseDoneFree == phase = "closing"
               /\ phase' = "closed"
               /\ UNCHANGED <<pending, failed>>
FailLog == pending
         /\ phase # "open"
         /\ (~SinkGated \/ ~TestDrains)
         /\ failed' = TRUE
         /\ pending' = FALSE
         /\ UNCHANGED phase
Drain == /\ TestDrains
         /\ pending
         /\ pending' = FALSE
         /\ UNCHANGED <<phase, failed>>
Next == \/ LogPending
        \/ FlushLog
        \/ Close
        \/ (SinkGated /\ CloseDoneGated)
        \/ (~SinkGated /\ CloseDoneFree)
        \/ FailLog
        \/ Drain
Spec == Init /\ [][Next]_vars
NoFailedLog == ~failed
NoLogAfterClose == phase # "closed" \/ ~pending
=============================================================================
