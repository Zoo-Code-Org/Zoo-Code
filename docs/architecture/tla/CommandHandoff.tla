---- MODULE CommandHandoff ----
\* Models the command-handoff signal contract for the terminal backends.
\* Source: the submission points of the two backends. TerminalProcess.run calls
\* sendText or shellIntegration.executeCommand; ExecaTerminalProcess.run spawns
\* execa. Sink: the boundary consumer in ExecuteCommandTool (executeCommandInTerminal)
\* that reads RooTerminalCallbacks to decide on the command state.
\* Failure 1: no handoff-time signal exists, so a boundary consumer reads stream
\* availability instead. The stream lags the handoff (ExecaTerminalProcess sets
\* the stream only after first output) or is absent, so a handed-off command
\* reads as unsubmitted.
\* Failure 2: a boundary consumer that assumes submission acts while the command
\* text never reached a shell, so feedback ordered at the boundary is consumed
\* before the command was handed off.
\* Failure 3: the handoff signal fires more than once per command, so an
\* accumulated consumer state corrupts.
\* Failure 4 (CR #2905 round 1, thread PRRT_kwDOSK-bwM7BKkKi): the handoff signal
\* fires on a spawn that failed, so the boundary reports a submission that
\* never reached a shell.
\* Failure 5 (CR #2905 round 2, thread PRRT_kwDOSK-bwM7BtMyB): a spawn failure
\* reported only through the rejected subprocess promise (execa 9 early error:
\* the child emits neither spawn nor error) leaves the wait unsettled, so the
\* command never completes and the terminal stays busy.
\* Invariant SignalMatchesTruth: every boundary read observes the true handoff
\* state (no false submitted, no false unsubmitted).
\* Invariant HandoffOnce: at most one handoff signal per command execution.
\* Invariant StreamAfterHandoff: a stream start is observed only after the
\* handoff fired (backend timeline property; oracle for the decisive traces).
\* Invariant HandoffImpliesShell: a fired handoff signal implies the shell
\* started (the command text reached it). Added for Failure 4.
\* Property WaitSettlesOnSpawnFailure: every failed spawn settles the wait (the
\* phase leaves waiting, so run reaches its completion path). Temporal; the
\* spec carries WF on SpawnFails so the fixed backend's settle is not defeated
\* by stuttering. Added for Failure 5.
\* StreamBeforeHandoff cfg overrides the Stream guard, so the invariant has a
\* falsifying trace instead of holding by construction alone.
\* EmitUnconfirmed cfg overrides ShellConfirms, so HandoffImpliesShell has a
\* falsifying trace instead of holding by construction alone.
\* RejectionIgnored cfg overrides WaitObservesPromise, so WaitSettlesOnSpawnFailure
\* has a falsifying trace instead of holding by construction alone.
\* Timeline: Begin (runCommand) -> Handoff (sendText or executeCommand or a
\* spawn-confirm) -> Stream (setActiveStream). Consult is any boundary read.
\* The stay in "waiting" models the shell-integration deferral window (oracle,
\* not modeled). Signal is the operator a boundary read evaluates. EmitHandoff
\* counts the signals one handoff emits. ShellConfirms says whether the spawn
\* succeeded when the handoff fired. StreamRequiresHandoff guards the Stream
\* action. WaitObservesPromise says whether the wait also rejects on the
\* subprocess promise; SpawnFails is the failed-spawn settle path and
\* spawnFailed records how the spawn settles (spawned, error event, promise
\* only). WF on SpawnFails in Spec makes the fixed settle a guarantee, not a
\* stuttering accident. All are cfg-overridable; every cfg assigns all of them
\* plus MaxConsults, and every cfg lists every invariant and the property, so
\* each sabotage fails exactly its named claim and nothing else is
\* machine-checked too.
\* Expected before the run: base holds by construction (HandoffSeen reads the
\* true state). Blind, StreamKeyed and NoSignal fail SignalMatchesTruth on
\* their named traces. DoubleEmit fails HandoffOnce. StreamBeforeHandoff fails
\* StreamAfterHandoff. EmitUnconfirmed fails HandoffImpliesShell. RejectionIgnored
\* fails WaitSettlesOnSpawnFailure on the promise-only failure trace. No cfg
\* violates TypeOK.
\* Result: base passes with 30 distinct states. Blind fails SignalMatchesTruth
\* (5 states) on the pre-handoff consult: observed TRUE, truth FALSE — the
\* issue-2278 boundary. StreamKeyed fails it (14 states) on a consult between
\* handoff and stream (the Execa lag). NoSignal fails it (14 states): the
\* pre-fix code has no handoff-time emit, so no read can observe the handoff.
\* DoubleEmit fails HandoffOnce (6 states). StreamBeforeHandoff fails
\* StreamAfterHandoff (5 states). EmitUnconfirmed fails HandoffImpliesShell
\* (5 states): the signal fires with ShellNeverSpawned, so sig=1 while
\* shell=0 — the spawn never succeeded. Its MaxConsults = 0 keeps the consult
\* off, so the named failure stays isolated. RejectionIgnored fails
\* WaitSettlesOnSpawnFailure (temporal violation, 27 states): the trace sits
\* on spawnFailed=2 (the failure arrives only through the rejected promise)
\* and never leaves waiting — the promise-only spawn failure of thread
\* PRRT_kwDOSK-bwM7BtMyB. TypeOK holds in every cfg; every cfg lists every
\* invariant and the property, so each run also re-checks the others.
\* Vacuity probe: Blind on the BASE cfg (Signal <- BlindSeen) violates
\* SignalMatchesTruth, so the invariant bites; reverted after the probe.
\* EmitUnconfirmed fails HandoffImpliesShell, so that invariant bites too.
\* RejectionIgnored fails WaitSettlesOnSpawnFailure, so the property bites too.
\* Ratchet: 2 covered, 2 added, 0 gap (CR #2905 round 1, 2026-12-08; round 2,
\* 2026-12-09).
\*   covered: thread PRRT_kwDOSK-bwM7BKkKG (classification test) and thread
\*     PRRT_kwDOSK-bwM7BKkKW (forwarding test timing) are test-only findings;
\*     SignalMatchesTruth and HandoffOnce already express their contracts.
\*   added: thread PRRT_kwDOSK-bwM7BKkKi (emit before spawn confirmation) ->
\*     shell state, ShellConfirms operator, HandoffImpliesShell invariant,
\*     EmitUnconfirmed cfg.
\*   added: thread PRRT_kwDOSK-bwM7BtMyB (promise-only spawn failure leaves the
\*     wait unsettled) -> spawnFailed outcome, SpawnFails action,
\*     WaitObservesPromise operator, WaitSettlesOnSpawnFailure property,
\*     RejectionIgnored cfg.
\* Not modeled: the shell-integration timer, retry-on-fallback, output text,
\* the queue itself (see QueueDrainRetry) and multiple concurrent commands.

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Signal(_, _), EmitHandoff(_), ShellConfirms, StreamRequiresHandoff(_), WaitObservesPromise, MaxConsults

VARIABLES phase, shell, sig, stream, consults, spawnFailed
vars == <<phase, shell, sig, stream, consults, spawnFailed>>

\* The true handoff state of the current command: the command text reached a
\* shell.
Truth == shell = 1

\* A boundary read. The fixed signal reads the handoff state.
Observed == Signal(sig, stream)

\* How the spawn settles, chosen at Begin: 0 = the shell started (the spawn
\* event fired), 1 = the failure arrives on the error event, 2 = the failure
\* arrives only through the rejected subprocess promise (execa 9 early error:
\* the child emits neither event).
Begin == /\ phase = "new"
         /\ spawnFailed' \in {0, 1, 2}
         /\ phase' = "waiting"
         /\ UNCHANGED <<shell, sig, stream, consults>>

\* The command text reaches a shell. One signal per handoff. ShellConfirms
\* says whether the spawn really succeeded: the fixed backend confirms the
\* shell first, a broken backend fires the signal without a shell. A settled
\* spawn failure cannot hand off, so only the spawned outcome does.
Handoff == /\ phase = "waiting"
           /\ spawnFailed = 0
           /\ phase' = "handed"
           /\ shell' = ShellConfirms
           /\ sig' = EmitHandoff(sig)
           /\ UNCHANGED <<stream, consults, spawnFailed>>

\* A failed spawn settles the wait with no handoff: the shell never got the
\* command text. The fixed wait rejects on the error event and, for the
\* promise-only failure, on the subprocess promise (WaitObservesPromise); a
\* broken wait listens to the events alone (CR #2905, thread
\* PRRT_kwDOSK-bwM7BtMyB).
SpawnFails == /\ phase = "waiting"
              /\ spawnFailed \in {1, 2}
              /\ (spawnFailed = 1 \/ WaitObservesPromise)
              /\ phase' = "failed"
              /\ UNCHANGED <<shell, sig, stream, consults, spawnFailed>>

\* Backend truth: the output stream starts only after the handoff. The guard
\* is a cfg-overridable operator so StreamAfterHandoff has a falsifying trace.
Stream == /\ stream = 0
          /\ StreamRequiresHandoff(sig)
          /\ stream' = 1
          /\ UNCHANGED <<phase, shell, sig, consults, spawnFailed>>

\* A boundary consumer reads the signal once.
Consult == /\ Len(consults) < MaxConsults
           /\ consults' = Append(consults, [observed |-> Observed, truth |-> Truth])
           /\ UNCHANGED <<phase, shell, sig, stream, spawnFailed>>

Next == Begin \/ Handoff \/ SpawnFails \/ Stream \/ Consult

Init == /\ phase = "new"
        /\ shell = 0
        /\ sig = 0
        /\ stream = 0
        /\ consults = <<>>
        /\ spawnFailed = 0

\* The fairness models the fixed backend's guaranteed settle: a pending wait
\* whose reject path is enabled does not stay pending forever.
Spec == Init /\ [][Next]_vars /\ WF_vars(SpawnFails)

TypeOK == /\ phase \in {"new", "waiting", "handed", "failed"}
          /\ shell \in 0..1
          /\ sig \in 0..2
          /\ stream \in 0..1
          /\ spawnFailed \in {0, 1, 2}
          /\ Len(consults) <= MaxConsults
          /\ \A i \in 1..Len(consults) : consults[i] \in [observed: BOOLEAN, truth: BOOLEAN]

HandoffOnce == sig <= 1

StreamAfterHandoff == (stream = 1) => (sig >= 1)

\* No handoff signal without a shell: the emit waits for the spawn
\* confirmation (CR #2905, thread PRRT_kwDOSK-bwM7BKkKi).
HandoffImpliesShell == (sig >= 1) => (shell = 1)

\* Every failed spawn settles the wait (CR #2905, thread PRRT_kwDOSK-bwM7BtMyB):
\* the phase leaves waiting, so the run reaches its completion path and the
\* terminal does not stay busy.
WaitSettlesOnSpawnFailure == [](spawnFailed # 0 => <> (phase # "waiting"))

SignalMatchesTruth == \A i \in 1..Len(consults) : consults[i].observed = consults[i].truth

====
