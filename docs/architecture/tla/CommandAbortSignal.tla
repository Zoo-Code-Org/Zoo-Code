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
\* Invariants: AbortedIsNamed (1), NoFalseAbort (2), UserAbortCarriesFlag
\* (4). KeepsExitStatement pins
\* that the abort statement is added in front of the exit statement, never
\* instead of it. Failure 3 is the aborted + signal slice of AbortedIsNamed.
\* Failure 4 (PR 2853 CR round 1): the completion re-emit in
\* BaseTerminal.shellExecutionComplete drops the process flag, so a user
\* abort never reaches the framing on the VSCE provider path.
\* Variants are framing overrides: NoMarker is the code before the fix.
\* AlwaysMark marks every result. SignalSuppresses marks only results without
\* a signal name. NoStamp is the pre-fix re-emit that forwards the exit
\* details verbatim.
\* Domain: six exit shapes times the two abort flags (details flag, process
\* flag). A dead event (undef) carries neither flag, so Init drops those
\* pairs. The exit statement text is modeled as its branch name; the branch
\* selection is the behavior, the wording is an oracle.
\* Expectation before the run: FixedFraming holds all five invariants in the
\* reachable 21 states. NoMarker and SignalSuppresses fail AbortedIsNamed
\* (SignalSuppresses on an aborted + signal state). AlwaysMark fails
\* NoFalseAbort on a non-aborted state. NoStamp fails UserAbortCarriesFlag
\* on a process-flag state.
\* Result: FixedFraming holds (21 distinct states). NoMarker fails
\* AbortedIsNamed on shape codeUndef, aborted TRUE. SignalSuppresses fails
\* AbortedIsNamed on shape sig, aborted TRUE. AlwaysMark fails NoFalseAbort
\* on shape undef, both flags FALSE. NoStamp fails UserAbortCarriesFlag on
\* shape codeUndef, details flag FALSE, process flag TRUE. The NoFalseAbort
\* antecedent grew with the second flag (ratchet, same commit). No false
\* counterexamples.
\* Replay: the pre-fix tests executeCommandTool.spec.ts and
\* ExecaTerminalProcess.spec.ts fail on the abort cases and pass the signal
\* cases; after the fix both pass. The null result: no reachable input beyond
\* the issue shape was found.
\* Cost: TLC under one second per cfg. Agent time about ten minutes.
\* Review ratchet: 0 covered, 2 added, 0 gaps (PR 2853 CR round 1:
\* Regression Evidence thread adds UserAbortCarriesFlag and the process-flag
\* input; pending-call thread pins the stamp-before-completion ordering the
\* same input models).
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

\* BaseTerminal.shellExecutionComplete re-emits the details with the process
\* abort flag stamped in (issue 833, the VSCE provider path).
Stamp(d) == [shape |-> d.shape, aborted |-> d.aborted \/ d.userAborted]

\* The code before the fix: the re-emit forwarded the exit details verbatim.
NoStampMerge(d) == [shape |-> d.shape, aborted |-> d.aborted]

TypeOK ==
    /\ inp.shape \in ExitShape
    /\ inp.aborted \in BOOLEAN
    /\ inp.userAborted \in BOOLEAN
    /\ out.marked \in BOOLEAN
    /\ out.exit \in {"undefMsg", "undefCode", "signal", "ok", "fail"}

Init ==
    \E s \in ExitShape, a \in BOOLEAN, u \in BOOLEAN :
        /\ ~(s = "undef" /\ (a \/ u))   \* a dead event carries no abort flag
        /\ inp = [shape |-> s, aborted |-> a, userAborted |-> u]
        /\ out = Framing(Stamp(inp))

Next == UNCHANGED <<inp, out>>

Spec == Init /\ [][Next]_<<inp, out>>

\* Failure 1: a user-aborted command names the user abort.
AbortedIsNamed == (~inp.aborted) \/ out.marked

\* Failure 2: a command with no abort source (neither the details flag nor
\* the process flag) does not name a user abort.
NoFalseAbort == (inp.aborted \/ inp.userAborted) \/ (~out.marked)

\* The abort statement is added in front of the exit statement.
KeepsExitStatement == out.exit = ExitStmt(inp.shape)

\* Failure 4: the re-emit carries the process flag into the framing, so a
\* user abort is named even when the exit details lack the flag.
UserAbortCarriesFlag == (~inp.userAborted) \/ out.marked

====
