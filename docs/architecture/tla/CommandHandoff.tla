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
\* Invariant SignalMatchesTruth: every boundary read observes the true handoff
\* state (no false submitted, no false unsubmitted).
\* Invariant HandoffOnce: at most one handoff signal per command execution.
\* Invariant StreamAfterHandoff: a stream start is observed only after the
\* handoff fired (backend timeline property; oracle for the decisive traces).
\* StreamBeforeHandoff cfg overrides the Stream guard, so the invariant has a
\* falsifying trace instead of holding by construction alone.
\* Timeline: Begin (runCommand) -> Handoff (sendText or executeCommand or spawn)
\* -> Stream (setActiveStream). Consult is any boundary read. The stay in
\* "waiting" models the shell-integration deferral window (oracle, not modeled).
\* Signal is the operator a boundary read evaluates. EmitHandoff counts the
\* signals one handoff emits. StreamRequiresHandoff guards the Stream action.
\* All three are cfg-overridable; every cfg assigns all three plus MaxConsults,
\* and every cfg lists every invariant, so each sabotage fails exactly its
\* named invariant and nothing else is machine-checked too.
\* Expected before the run: base holds by construction (HandoffSeen reads the
\* true state). Blind, StreamKeyed and NoSignal fail SignalMatchesTruth on
\* their named traces. DoubleEmit fails HandoffOnce. StreamBeforeHandoff
\* fails StreamAfterHandoff. No cfg violates TypeOK.
\* Result: base passes with 18 distinct states. Blind fails SignalMatchesTruth
\* (3 states) on the pre-handoff consult: observed TRUE, truth FALSE — the
\* issue-2278 boundary. StreamKeyed fails it (8 states) on a consult between
\* handoff and stream (the Execa lag). NoSignal fails it (8 states): the
\* pre-fix code has no handoff-time emit, so no read can observe the handoff.
\* DoubleEmit fails HandoffOnce (4 states). StreamBeforeHandoff fails
\* StreamAfterHandoff (3 states). TypeOK holds in every cfg; every cfg lists
\* every invariant, so each run also re-checks the others.
\* Vacuity probe: Blind on the BASE cfg (Signal <- BlindSeen) violates
\* SignalMatchesTruth, so the invariant bites; reverted after the probe.
\* Ratchet: 0 covered, 0 added, 0 gap (first version).
\* Not modeled: the shell-integration timer, retry-on-fallback, output text,
\* the queue itself (see QueueDrainRetry) and multiple concurrent commands.

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Signal(_, _), EmitHandoff(_), StreamRequiresHandoff(_), MaxConsults

VARIABLES phase, sig, stream, consults
vars == <<phase, sig, stream, consults>>

\* The true handoff state of the current command.
Truth == sig >= 1

\* A boundary read. The fixed signal reads the handoff state.
Observed == Signal(sig, stream)

Begin == /\ phase = "new"
         /\ phase' = "waiting"
         /\ UNCHANGED <<sig, stream, consults>>

\* The command text reaches a shell. One signal per handoff.
Handoff == /\ phase = "waiting"
           /\ phase' = "handed"
           /\ sig' = EmitHandoff(sig)
           /\ UNCHANGED <<stream, consults>>

\* Backend truth: the output stream starts only after the handoff. The guard
\* is a cfg-overridable operator so StreamAfterHandoff has a falsifying trace.
Stream == /\ stream = 0
          /\ StreamRequiresHandoff(sig)
          /\ stream' = 1
          /\ UNCHANGED <<phase, sig, consults>>

\* A boundary consumer reads the signal once.
Consult == /\ Len(consults) < MaxConsults
           /\ consults' = Append(consults, [observed |-> Observed, truth |-> Truth])
           /\ UNCHANGED <<phase, sig, stream>>

Next == Begin \/ Handoff \/ Stream \/ Consult

Init == /\ phase = "new"
        /\ sig = 0
        /\ stream = 0
        /\ consults = <<>>

Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"new", "waiting", "handed"}
          /\ sig \in 0..2
          /\ stream \in 0..1
          /\ Len(consults) <= MaxConsults
          /\ \A i \in 1..Len(consults) : consults[i] \in [observed: BOOLEAN, truth: BOOLEAN]

HandoffOnce == sig <= 1

StreamAfterHandoff == (stream = 1) => (sig >= 1)

SignalMatchesTruth == \A i \in 1..Len(consults) : consults[i].observed = consults[i].truth

====
