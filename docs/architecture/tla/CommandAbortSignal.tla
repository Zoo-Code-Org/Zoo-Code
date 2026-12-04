---- MODULE CommandAbortSignal ----
\* Models formatExitStatus (src/core/tools/ExecuteCommandTool.ts). It frames the
\* command exit details into the tool result string the model reads.
\* Source: the shell_execution_complete event. The execa provider emits it in
\* ExecaTerminalProcess.run; the vscode provider emits it through
\* BaseTerminal.shellExecutionComplete from TerminalRegistry. The user abort
\* flag is set by the process abort() that the Abort button (Task
\* handleTerminalOperation) and the user command timeout call.
\* Sink: the tool result string of ExecuteCommandTool.
\* Failure 1: a user-aborted command is framed without the abort statement, so
\* the model misreads the SIGKILL as an OOM kill or a crash (issue 833).
\* Failure 2: the framing claims a user abort for a command that was never
\* aborted (a real OOM kill must still read as a signal, not as an abort).
\* Failure 3: the abort statement is lost on the aborted + signal result, the
\* exact shape of the issue, because the signal branch returns early.
\* Invariants: AbortedIsNamed (1), NoFalseAbort (2). KeepsExitStatement pins
\* that the abort statement is added in front of the exit statement, never
\* instead of it. Failure 3 is the aborted + signal slice of AbortedIsNamed.
\* Variants are framing overrides: NoMarker is the code before the fix.
\* AlwaysMark marks every result. SignalSuppresses marks only results without
\* a signal name.
\* Domain: six exit shapes times the abort flag. A dead event (undef) carries
\* no abort flag, so Init drops that one pair. The exit statement text is
\* modeled as its branch name; the branch selection is the behavior, the
\* wording is an oracle.
\* Expectation before the run: FixedFraming holds all four invariants in the
\* reachable 11 states. NoMarker and SignalSuppresses fail AbortedIsNamed
\* (SignalSuppresses on an aborted + signal state). AlwaysMark fails
\* NoFalseAbort on a non-aborted state.
\* Result: FixedFraming holds (11 distinct states). NoMarker fails
\* AbortedIsNamed on shape codeUndef, aborted TRUE. SignalSuppresses fails
\* AbortedIsNamed on shape sig, aborted TRUE. AlwaysMark fails NoFalseAbort on
\* shape undef, aborted FALSE. No false counterexamples.
\* Replay: the pre-fix tests executeCommandTool.spec.ts and
\* ExecaTerminalProcess.spec.ts fail on the abort cases and pass the signal
\* cases; after the fix both pass. The null result: no reachable input beyond
\* the issue shape was found.
\* Cost: TLC under one second per cfg. Agent time about ten minutes.
\* Review ratchet: 0 covered, 0 added, 0 gaps (first version).
\* TLC checks this model, not implementation correctness.

EXTENDS Naturals

CONSTANT Framing(_)   \* the framing operator under test, overridden by every cfg

VARIABLES inp, out

\* Exit shapes the tool can receive.
\* undef: no completion event. codeUndef: exitCode undefined, no signal.
\* ok: exit code 0. fail: exit code not 0. sig: signal name, no core dump
\* note. sigCore: signal name plus core dump possible.
ExitShape == {"undef", "codeUndef", "ok", "fail", "sig", "sigCore"}

HasDetails(s) == s /= "undef"

SignalPresent(s) == s \in {"sig", "sigCore"}

\* The exit statement branch the code picks for each shape.
ExitStmt(s) ==
    CASE s = "undef" -> "undefMsg"
    [] s = "codeUndef" -> "undefCode"
    [] SignalPresent(s) -> "signal"
    [] s = "ok" -> "ok"
    [] s = "fail" -> "fail"

\* The fixed framing: name the user abort in front of the exit statement
\* whenever the flag is set, in every branch.
FixedFraming(d) == [marked |-> d.aborted, exit |-> ExitStmt(d.shape)]

\* The code before the fix: no abort statement anywhere.
OldFraming(d) == [marked |-> FALSE, exit |-> ExitStmt(d.shape)]

\* A wrong fix that names an abort for every command.
AlwaysMarkFraming(d) == [marked |-> TRUE, exit |-> ExitStmt(d.shape)]

\* A wrong fix that loses the abort statement when a signal name is present.
SignalSuppressesFraming(d) ==
    [marked |-> d.aborted /\ ~SignalPresent(d.shape), exit |-> ExitStmt(d.shape)]

TypeOK ==
    /\ inp.shape \in ExitShape
    /\ inp.aborted \in BOOLEAN
    /\ out.marked \in BOOLEAN
    /\ out.exit \in {"undefMsg", "undefCode", "signal", "ok", "fail"}

Init ==
    \E s \in ExitShape, a \in BOOLEAN :
        /\ ~(s = "undef" /\ a)   \* a dead event carries no abort flag
        /\ inp = [shape |-> s, aborted |-> a]
        /\ out = Framing([shape |-> s, aborted |-> a])

Next == UNCHANGED <<inp, out>>

Spec == Init /\ [][Next]_<<inp, out>>

\* Failure 1: a user-aborted command names the user abort.
AbortedIsNamed == (~inp.aborted) \/ out.marked

\* Failure 2: a command that was never aborted does not name a user abort.
NoFalseAbort == inp.aborted \/ (~out.marked)

\* The abort statement is added in front of the exit statement.
KeepsExitStatement == out.exit = ExitStmt(inp.shape)

====
