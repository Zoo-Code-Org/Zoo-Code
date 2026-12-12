---- MODULE CommandHandoff ----
\* Models the command-handoff signal contract for the terminal backends.
\* Source: the submission points of the two backends. TerminalProcess.run calls

\* sendText or shellIntegration.executeCommand; ExecaTerminalProcess.run spawns
\* execa. Sink: the boundary consumer in ExecuteCommandTool (executeCommandInTerminal)

\* that reads RooTerminalCallbacks to decide on the command state.
\* Failure 1: no handoff-time signal exists, so a boundary consumer reads

\* stream availability instead.

\* The stream lags the handoff or is absent, so a handed-off command reads
\* as unsubmitted.

\* Failure 2: a boundary consumer that assumes submission acts while the
\* command text never reached a shell.

\* Feedback ordered at the boundary is then consumed before the handoff.
\* Failure 3: the handoff signal fires more than once per command, so an

\* accumulated consumer state corrupts.
\* Failure 4 (CR #2905 round 1, thread PRRT_kwDOSK-bwM7BKkKi): the handoff signal

\* fires on a spawn that failed, so the boundary reports a submission that
\* never reached a shell.

\* Failure 5 (CR #2905 round 2, thread PRRT_kwDOSK-bwM7BtMyB): a spawn failure
\* reported only through the rejected subprocess promise leaves the wait unsettled.

\* The child emits neither spawn nor error (execa 9 early error), so the
\* command never completes and the terminal stays busy.

\* Failure 6 (CR #2905 round 3): a failed run with no exit code reports the
\* success default 0, so the consumer reads a false success.

\* Invariant SignalMatchesTruth: every boundary read observes the true handoff
\* state (no false submitted, no false unsubmitted).

\* Invariant HandoffOnce: at most one handoff signal per command execution.
\* Invariant StreamAfterHandoff: a stream start is observed only after the

\* handoff fired (backend timeline property; oracle for the decisive traces).
\* Invariant HandoffImpliesShell: a fired handoff signal implies the shell

\* started (the command text reached it). Added for Failure 4.
\* Property WaitSettlesOnSpawnFailure: every failed spawn settles the wait.

\* The phase leaves waiting, so run reaches its completion path.

\* The property is temporal. The spec carries WF on SpawnFails, so stuttering
\* does not defeat the fixed settle. Added for Failure 5.

\* Invariant NoFalseSuccess: a failed run never reports success. Once the
\* final report fires, the reported code is nonzero. Added for Failure 6.

\* StreamBeforeHandoff overrides the Stream guard, so StreamAfterHandoff has
\* a falsifying trace instead of holding by construction alone.

\* EmitUnconfirmed overrides ShellConfirms, so HandoffImpliesShell has a
\* falsifying trace instead of holding by construction alone.

\* RejectionIgnored overrides WaitObservesPromise, so the property has a
\* falsifying trace instead of holding by construction alone.

\* SuccessDefault overrides FailureCode, so NoFalseSuccess has a falsifying
\* trace instead of holding by construction alone.

\* Timeline: Begin (runCommand) -> Handoff (sendText or executeCommand or a
\* spawn-confirm) -> Stream (setActiveStream). Consult is any boundary read.

\* FailReport closes a failed run: it reports the exit code of the failure.
\* The stay in "waiting" models the shell-integration deferral (oracle).

\* Signal is the operator that a boundary read evaluates.

\* EmitHandoff counts the signals of one handoff. ShellConfirms says whether
\* the spawn succeeded when the handoff fired.

\* StreamRequiresHandoff guards the Stream action. WaitObservesPromise says
\* whether the wait also rejects on the subprocess promise.

\* SpawnFails is the failed-spawn settle path. spawnFailed records how the
\* spawn settles: spawned, error event, or promise only.

\* WF on SpawnFails makes the fixed settle a guarantee, not a stutter.
\* Every cfg assigns every constant and lists every invariant and property.

\* FailureCode maps a failed run with no exit code to the reported code.
\* reported records that code. reportDone says the final report fired.

\* Expected before the run: base holds by construction (HandoffSeen reads the
\* true state). Blind, StreamKeyed and NoSignal fail SignalMatchesTruth.

\* DoubleEmit fails HandoffOnce. StreamBeforeHandoff fails StreamAfterHandoff.
\* EmitUnconfirmed fails HandoffImpliesShell.

\* RejectionIgnored fails WaitSettlesOnSpawnFailure on the promise-only trace.
\* SuccessDefault fails NoFalseSuccess. No cfg violates TypeOK.

\* Result: base passes with 36 distinct states. Blind fails SignalMatchesTruth
\* (5 states) on the pre-handoff consult: observed TRUE, truth FALSE.

\* StreamKeyed fails it (14 states) on a consult between handoff and stream.
\* NoSignal fails it (14 states): no handoff-time emit exists before the fix.

\* DoubleEmit fails HandoffOnce (6 states). StreamBeforeHandoff fails
\* StreamAfterHandoff (5 states).

\* EmitUnconfirmed fails HandoffImpliesShell (5 states): sig=1 while shell=0.
\* Its MaxConsults = 0 keeps the consult off, so the failure stays isolated.

\* RejectionIgnored fails WaitSettlesOnSpawnFailure (30 states): the trace
\* sits on spawnFailed=2 and never leaves waiting. TypeOK holds in every cfg.

\* SuccessDefault fails NoFalseSuccess (9 states): the final report claims
\* success (reported=0) for a run with failed=1 and no exit code.

\* Vacuity probe: Blind on the BASE cfg (Signal <- BlindSeen) violates
\* SignalMatchesTruth, so the invariant bites; reverted after the probe.

\* EmitUnconfirmed fails HandoffImpliesShell, so that invariant bites too.
\* RejectionIgnored fails WaitSettlesOnSpawnFailure, so the property bites too.

\* SuccessDefault fails NoFalseSuccess, so that invariant bites too.
\* Cost: TLC states per cfg in the Result lines. Wall time was not measured.

\* Ratchet: 4 covered, 3 added, 0 gap (CR #2905 rounds 1-3, 2026-12-08 to
\* 2026-12-10; round 3 adds two covered and one added).

\*   covered: thread PRRT_kwDOSK-bwM7BKkKG (classification test) and thread
\*     PRRT_kwDOSK-bwM7BKkKW (forwarding test timing) are test-only findings;

\*     SignalMatchesTruth and HandoffOnce already express their contracts.
\*   added: thread PRRT_kwDOSK-bwM7BKkKi (emit before spawn confirmation) ->

\*     shell state, ShellConfirms operator, HandoffImpliesShell invariant,
\*     EmitUnconfirmed cfg.

\*   added: thread PRRT_kwDOSK-bwM7BtMyB -> spawnFailed outcome, SpawnFails,
\*     WaitObservesPromise, WaitSettlesOnSpawnFailure, RejectionIgnored cfg.

\*   covered: thread PRRT_kwDOSK-bwM7CF3MG (record the model cost) and thread
\*     PRRT_kwDOSK-bwM7CF3MK (two-line comments) are header defects only.

\*   added: latest CR review, outside-diff finding on the exit-code default
\*     (ExecaTerminalProcess.ts) -> failed, reported and reportDone state,

\*     FailureCode operator, NoFalseSuccess invariant, SuccessDefault cfg.
\* Not modeled: the shell-integration timer, retry-on-fallback, output text.

\* The queue itself (see QueueDrainRetry) and concurrent commands stay out.

\* The exit code value stays an oracle. Only the success claim of the final
\* report is modeled: a failed run must not report the code 0.

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Signal(_, _), EmitHandoff(_), ShellConfirms, StreamRequiresHandoff(_), WaitObservesPromise, FailureCode, MaxConsults

VARIABLES phase, shell, sig, stream, consults, spawnFailed, failed, reported, reportDone
vars == <<phase, shell, sig, stream, consults, spawnFailed, failed, reported, reportDone>>

\* The true handoff state of the current command: the command text reached a
\* shell.
Truth == shell = 1

\* A boundary read. The fixed signal reads the handoff state.
Observed == Signal(sig, stream)

\* How the spawn settles, chosen at Begin: 0 means the shell started.
\* 1 means the failure arrives on the error event.

\* 2 means the failure arrives only through the rejected subprocess promise.
\* That is the execa 9 early error: the child emits neither event.
Begin == /\ phase = "new"
         /\ spawnFailed' \in {0, 1, 2}
         /\ phase' = "waiting"
         /\ failed' = 0
         /\ reported' = 0
         /\ reportDone' = 0
         /\ UNCHANGED <<shell, sig, stream, consults>>

\* The command text reaches a shell. One signal fires per handoff.
\* ShellConfirms says whether the spawn really succeeded.

\* The fixed backend confirms the shell first. A broken backend fires the
\* signal without a shell. A settled failure cannot hand off.
Handoff == /\ phase = "waiting"
           /\ spawnFailed = 0
           /\ phase' = "handed"
           /\ shell' = ShellConfirms
           /\ sig' = EmitHandoff(sig)
           /\ UNCHANGED <<stream, consults, spawnFailed, failed, reported, reportDone>>

\* A failed spawn settles the wait with no handoff: no shell got the text.
\* The fixed wait rejects on the error event and on the promise.

\* A broken wait listens to the events alone (CR #2905, thread
\* PRRT_kwDOSK-bwM7BtMyB). The promise-only case then never settles.
SpawnFails == /\ phase = "waiting"
              /\ spawnFailed \in {1, 2}
              /\ (spawnFailed = 1 \/ WaitObservesPromise)
              /\ phase' = "failed"
              /\ failed' = 1
              /\ UNCHANGED <<shell, sig, stream, consults, spawnFailed, reported, reportDone>>

\* Backend truth: the output stream starts only after the handoff. The guard
\* is a cfg-overridable operator so StreamAfterHandoff has a falsifying trace.
Stream == /\ stream = 0
          /\ StreamRequiresHandoff(sig)
          /\ stream' = 1
          /\ UNCHANGED <<phase, shell, sig, consults, spawnFailed, failed, reported, reportDone>>

\* The completion report of a failed run. FailureCode maps the missing
\* exit code to the reported code; the fixed map never returns 0.

\* The sabotage map returns the success default 0 for a failed run.
FailReport == /\ phase = "failed"
              /\ failed = 1
              /\ reportDone = 0
              /\ reported' = FailureCode
              /\ reportDone' = 1
              /\ UNCHANGED <<phase, shell, sig, stream, consults, spawnFailed, failed>>

\* A boundary consumer reads the signal once.
Consult == /\ Len(consults) < MaxConsults
           /\ consults' = Append(consults, [observed |-> Observed, truth |-> Truth])
           /\ UNCHANGED <<phase, shell, sig, stream, spawnFailed, failed, reported, reportDone>>

Next == Begin \/ Handoff \/ SpawnFails \/ FailReport \/ Stream \/ Consult

Init == /\ phase = "new"
        /\ shell = 0
        /\ sig = 0
        /\ stream = 0
        /\ consults = <<>>
        /\ spawnFailed = 0
        /\ failed = 0
        /\ reported = 0
        /\ reportDone = 0

\* The fairness models the fixed backend's guaranteed settle: a pending wait
\* whose reject path is enabled does not stay pending forever.
Spec == Init /\ [][Next]_vars /\ WF_vars(SpawnFails)

TypeOK == /\ phase \in {"new", "waiting", "handed", "failed"}
          /\ shell \in 0..1
          /\ sig \in 0..2
          /\ stream \in 0..1
          /\ spawnFailed \in {0, 1, 2}
          /\ failed \in 0..1
          /\ reported \in 0..1
          /\ reportDone \in 0..1
          /\ Len(consults) <= MaxConsults
          /\ \A i \in 1..Len(consults) : consults[i] \in [observed: BOOLEAN, truth: BOOLEAN]

HandoffOnce == sig <= 1

StreamAfterHandoff == (stream = 1) => (sig >= 1)

\* No handoff signal without a shell: the emit waits for the spawn
\* confirmation (CR #2905, thread PRRT_kwDOSK-bwM7BKkKi).
HandoffImpliesShell == (sig >= 1) => (shell = 1)

\* Every failed spawn settles the wait (CR #2905, thread PRRT_kwDOSK-bwM7BtMyB).
\* The phase leaves waiting, so the terminal does not stay busy.
WaitSettlesOnSpawnFailure == [](spawnFailed /= 0 => <> (phase /= "waiting"))

\* A failed run never reports success (CR #2905 round 3). A run with
\* failed=1 and no exit code must not report the code 0.
NoFalseSuccess == (failed = 1 /\ reportDone = 1) => (reported /= 0)

SignalMatchesTruth == \A i \in 1..Len(consults) : consults[i].observed = consults[i].truth

====
