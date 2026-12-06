---- MODULE CommandAbortSignal ----
\* Models formatExitStatus (src/core/tools/ExecuteCommandTool.ts). It frames the
\* command exit details into the tool result string the model reads.
\* Source: the shell_execution_complete event. The execa provider emits it in
\* ExecaTerminalProcess.run; the vscode provider emits it through
\* BaseTerminal.shellExecutionComplete from TerminalRegistry. The user abort
\* flag is set by the process abort() that the Abort button (Task
\* handleTerminalOperation) and the user command timeout call.
\* Sink: the tool result string of ExecuteCommandTool.
\* Actions (PR 2853 CR round 2): Abort, Complete, Frame are separate actions
\* with every interleaving; the model checks the event orders instead of
\* assuming the stamp happens first. Abort fires only while the command is
\* live; an abort after completion is a DeadAbort the sink never reads.
\* Failure 1: a user-aborted command is framed without the abort statement, so
\* the model misreads the SIGKILL as an OOM kill or a crash (issue 833).
\* Failure 2: the framing claims a user abort for a command that was never
\* aborted (a real OOM kill must still read as a signal, not as an abort).
\* Failure 3: the abort statement is lost on the aborted + signal result, the
\* exact shape of the issue, because the signal branch returns early.
\* Invariants: AbortedIsNamed (1), NoFalseAbort (2), UserAbortCarriesFlag (4).
\* KeepsExitStatement pins that the abort statement is added in front of the
\* exit statement, never instead of it. Failure 3 is the aborted + signal
\* slice of AbortedIsNamed.
\* Failure 4 (PR 2853 CR round 1): the completion re-emit in
\* BaseTerminal.shellExecutionComplete drops the process flag, so a user
\* abort never reaches the framing on the VSCE provider path.
\* Variants are framing overrides: NoMarker is the code before the fix.
\* AlwaysMark marks every result. SignalSuppresses marks only results without
\* a signal name. NoStamp is the pre-fix re-emit that forwards the exit
\* details verbatim.
\* Domain: five completion shapes (codeUndef, ok, fail, sig, sigCore) for the
\* emitted details; the dead event is the det = "none" state. The history bit
\* pre records an abort that fired before completion; the wording of the exit
\* statement is an oracle, the branch selection is the behavior.
\* Expectation before the run: FixedFraming holds all five invariants in the
\* ordered model. NoMarker and SignalSuppresses fail AbortedIsNamed
\* (SignalSuppresses on an aborted + signal state). AlwaysMark fails
\* NoFalseAbort on a non-aborted state. NoStamp fails UserAbortCarriesFlag on
\* an abort-before-completion trace.
\* Result (measured, TLC 1.7.4): FixedFraming holds (52 distinct states).
\* NoMarker fails AbortedIsNamed on shape codeUndef, details flag TRUE.
\* SignalSuppresses fails AbortedIsNamed on shape sig, details flag TRUE.
\* AlwaysMark fails NoFalseAbort on shape codeUndef, details flag FALSE.
\* NoStamp fails UserAbortCarriesFlag on the Abort -> Complete(codeUndef)
\* trace with details flag FALSE, abort flag TRUE. No false counterexamples.
\* Replay: the pre-fix tests executeCommandTool.spec.ts and
\* ExecaTerminalProcess.spec.ts fail on the abort cases and pass the signal
\* cases; after the fix both pass. The null result: no reachable input beyond
\* the issue shape was found.
\* Cost: TLC under one second per cfg. Agent time about ten minutes.
\* Review ratchet: 2 covered, 3 added, 0 gaps (PR 2853 CR round 1 threads:
\* Regression Evidence adds UserAbortCarriesFlag and the process-flag input;
\* pending-call thread pins the stamp ordering the same input models. Round 2
\* thread 4809231507 adds the ordered Abort/Complete/Frame actions. Thread
\* 4809231509 (explicit aborted-false table row) is covered by NoFalseAbort,
\* which already pins the no-marker failure the row guards. The round-2
\* outside-diff finding (keep the abort framing when the completion event
\* lacks exit details) is covered by the codeUndef slice of AbortedIsNamed;
\* the tool-side fallback ships with a unit test in the same commit.)
\* TLC checks this model, not implementation correctness.

EXTENDS Naturals

CONSTANT Framing(_)   \* the framing operator under test, overridden by every cfg

VARIABLES live, uflag, pre, det, out

\* Exit shapes of an emitted completion event.
\* codeUndef: exitCode undefined, no signal. ok: exit code 0.
\* fail: exit code not 0. sig: signal name, no core dump note.
\* sigCore: signal name plus core dump possible.
ExitShape == {"codeUndef", "ok", "fail", "sig", "sigCore"}

SignalPresent(s) == s \in {"sig", "sigCore"}

\* The exit statement branch the code picks for each shape.
ExitStmt(s) ==
    CASE s = "codeUndef" -> "undefCode"
    [] SignalPresent(s) -> "signal"
    [] s = "ok" -> "ok"
    [] s = "fail" -> "fail"

\* The fixed framing: name the user abort in front of the exit statement
\* whenever the flag is set, in every branch. kind = "some" keeps the record
\* shape uniform with det, so TypeOK reads out.kind on every state.
FixedFraming(d) == [kind |-> "some", marked |-> d.aborted, exit |-> ExitStmt(d.shape)]

\* The code before the fix: no abort statement anywhere.
OldFraming(d) == [kind |-> "some", marked |-> FALSE, exit |-> ExitStmt(d.shape)]

\* A wrong fix that names an abort for every command.
AlwaysMarkFraming(d) == [kind |-> "some", marked |-> TRUE, exit |-> ExitStmt(d.shape)]

\* A wrong fix that loses the abort statement when a signal name is present.
SignalSuppressesFraming(d) ==
    [kind |-> "some", marked |-> d.aborted /\ ~SignalPresent(d.shape), exit |-> ExitStmt(d.shape)]

\* BaseTerminal.shellExecutionComplete re-emits the details with the process
\* abort flag stamped in at completion time (issue 833, the VSCE path).
Stamp(s, a, u) == [kind |-> "some", shape |-> s, aborted |-> a \/ u]

\* The code before the fix: the re-emit forwarded the exit details verbatim.
NoStampMerge(s, a, u) == [kind |-> "some", shape |-> s, aborted |-> a]

TypeOK ==
    /\ live \in BOOLEAN
    /\ uflag \in BOOLEAN
    /\ pre \in BOOLEAN
    /\ det.kind \in {"none", "some"}
    /\ det.kind = "none" \/ (det.shape \in ExitShape /\ det.aborted \in BOOLEAN)
    /\ out.kind \in {"none", "some"}
    /\ out.kind = "none" \/ (out.marked \in BOOLEAN /\ out.exit \in {"undefCode", "signal", "ok", "fail"})

DetNone == [kind |-> "none"]

OutNone == [kind |-> "none"]

Init ==
    /\ live = TRUE
    /\ uflag = FALSE
    /\ pre = FALSE
    /\ det = DetNone
    /\ out = OutNone

\* The Abort button or the command timeout aborts a live command.
Abort == live = TRUE /\ uflag' = TRUE /\ pre' = TRUE /\ UNCHANGED <<live, det, out>>

\* An abort() after completion stamps the process field, but the terminal
\* has released the process, so the sink never reads it: a stutter.
DeadAbort == live = FALSE /\ uflag' = TRUE /\ UNCHANGED <<live, pre, det, out>>

\* The shell execution completes: the emitted details carry the process
\* flag stamped at this moment; the command stops being live.
Complete(s, a) ==
    live = TRUE
    /\ det.kind = "none"
    /\ det' = Stamp(s, a, uflag)
    /\ live' = FALSE
    /\ UNCHANGED <<uflag, pre, out>>

\* formatExitStatus frames the emitted details once.
Frame ==
    det.kind = "some"
    /\ out.kind = "none"
    /\ out' = Framing(det)
    /\ UNCHANGED <<live, uflag, pre, det>>

Next == Abort \/ DeadAbort \/ (\E s \in ExitShape, a \in BOOLEAN : Complete(s, a)) \/ Frame

Spec == Init /\ [][Next]_<<live, uflag, pre, det, out>>

\* Failure 1: a framed user-aborted command names the user abort.
AbortedIsNamed == (out.kind = "none") \/ (~det.aborted) \/ out.marked

\* Failure 2: a framed command whose emitted details carry no abort does
\* not name a user abort.
NoFalseAbort == (out.kind = "none") \/ det.aborted \/ (~out.marked)

\* The abort statement is added in front of the exit statement.
KeepsExitStatement == (out.kind = "none") \/ (out.exit = ExitStmt(det.shape))

\* Failure 4: an abort that fired before completion reaches the emitted
\* details, so the framing names it even when the raw exit flag is FALSE.
\* A late-only abort (pre FALSE) demands nothing.
UserAbortCarriesFlag == (det.kind = "none") \/ (~pre) \/ det.aborted

====
