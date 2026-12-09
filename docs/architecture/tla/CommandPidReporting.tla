---- MODULE CommandPidReporting ----
\* Issue 2813. Source: ExecaTerminalProcess.run() hands a pid to
\* BaseTerminal.setActiveStream, which emits shell_execution_started.
\* Sink: ExecuteCommandTool.onShellExecutionStarted posts CommandExecutionStatus
\* with that pid to the interface (CommandExecution.tsx shows it).
\* Failure: the interface shows a pid that does not name the real command
\* process, so the user kills or inspects the wrong process. Three ways:
\* (a) the emission runs before the ps refinement, (b) the refinement replaces
\* the root pid after the shell replaced itself with the command, (c) the
\* wrapper shell path contains spaces and the shape check rejects it.
\* Invariant: ReportedPidMatchesCommand - a reported pid identifies the live
\* command process, apart from the two documented fallbacks (psTree failure,
\* root-args lookup unavailable).
\* Model: execa spawns a wrapper shell whose pid is subprocess.pid (shellPid).
\* The command either replaces the shell (cmdPid = shellPid, exec) or runs as
\* its child (Forked). treeChild is the first descendant the ps tree reports
\* (0 = none): the command itself when forked, a grandchild under a replaced
\* shell otherwise. lookupOk is the psTree outcome oracle (PR 2838 thread
\* 4803237811): a failed psTree keeps the shell pid. argsOk is the
\* root-argument lookup outcome oracle (PR 2838 round 2 thread on line 59):
\* when psTree succeeded but the root args are unavailable, the code keeps the
\* previous refinement and moves the pid to the tree child even on a replaced
\* root. wrapperOk is the wrapper-check outcome oracle (PR 2838 round 4
\* thread on tla lines 25-26), independent of the pid identity: on a live
\* fork the normalized check passes, so wrapperOk is TRUE there; on a
\* replaced root the model explores both outcomes - a check that accepts the
\* replacement is neutralized by the identity tie in the fixed decision, and
\* the NoCommandText sabotage shows its consequence. The refinement moves the
\* pid only when the lookup succeeded, the tree child exists, and either the
\* root args are unavailable or the check passed AND the tree child is the
\* command (treeChild = cmdPid). Report is the one setActiveStream emission.
\* Exit ends the command. The fixed code awaits the refinement
\* (AwaitRefinement).
\* Expect the Unguarded sabotage (emission before refinement) to fail
\* ReportedPidMatchesCommand with trace Init -> Report on a forked live
\* command. Expect the UncheckedWrapper sabotage (child selected without the
\* wrapper check) to fail ReportedPidMatchesCommand with trace
\* Init -> Refine -> Report on a replaced shell that has a grandchild. Expect
\* the NoArgsFallback sabotage (args-failure disjunct dropped) to fail
\* ArgsFailureKeepsPreviousRefinement on a replaced shell with a grandchild
\* and unavailable root args. Expect the NoCommandText sabotage (identity tie
\* dropped, check outcome kept) to fail ReportedPidMatchesCommand on a
\* replaced shell with a grandchild whose check accepted the replacement.
\* Result: exactly those traces. Base holds. Vacuity probes: drop the
\* lookupOk conjunct and FailedLookupKeepsShellPid fails; force the decision
\* to FALSE and SuccessfulRefinementFindsCommand fails; drop the args-failure
\* disjunct and ArgsFailureKeepsPreviousRefinement fails.
\* Cost: base 312 distinct states, Unguarded 98, UncheckedWrapper 173,
\* NoArgsFallback 67, NoCommandText 177, under a second each.
\* Null result: the fixed gate admits no other violation in this domain.
\* Review counts (PR 2838 round 1, 2026-12-04): 1 covered, 2 added, 0 gap.
\* covered: thread 4803237825 - the first version already pins the report
\*   ordering (no emission before the refinement); the fix strengthens the
\*   unit test, not the model.
\* added: thread 4803237811 - lookupOk outcome oracle plus
\*   SuccessfulRefinementFindsCommand and FailedLookupKeepsShellPid.
\* added: thread 4803237830 - treeChild data plus the wrapper check and the
\*   UncheckedWrapper sabotage cfg.
\* Review counts (PR 2838 round 2, 2026-12-09): 0 covered, 1 added, 1 gap.
\* added: thread on tla line 59 - argsOk oracle plus
\*   ArgsFailureKeepsPreviousRefinement, the ReportedPidMatchesCommand
\*   fallback disjunct, and the NoArgsFallback sabotage cfg.
\* gap: thread on processInfo line 38 (shell paths with spaces) - the model
\*   abstracts the wrapper shape as treeChild = cmdPid; how the root args
\*   string is parsed for the shell path stays outside the outcome model.
\* Review counts (PR 2838 round 3, 2026-12-09): 1 covered, 0 added, 0 gap.
\* covered: thread on processInfo line 41 (a replacement root reproduces the
\*   wrapper shape) - the treeChild = cmdPid tie already excludes it on the
\*   model; the fix adds the command-text match to the code check only.
\* Review counts (PR 2838 round 4, 2026-12-09): 0 covered, 1 added, 1 gap.
\* added: thread on tla lines 25-26 - wrapperOk oracle independent of the
\*   pid identity plus the NoCommandText sabotage cfg (identity tie dropped).
\* gap: thread on processInfo line 50 (trailing spaces, newline folding) -
\*   the ps args representation stays outside the outcome model; the Init
\*   constraint wrapperOk = TRUE on a live fork documents the normalized
\*   check property the representation fix establishes.
\* Review counts (PR 2838 round 5, 2026-12-09): 0 covered, 0 added, 1 gap.
\* gap: thread on processInfo line 34 (a newline run maps to the same number
\*   of spaces) - same class as the round-4 gap; the lookup representation
\*   stays outside the outcome model.
EXTENDS Naturals
CONSTANT RefinesToCommand(_, _, _, _, _)
VARIABLES shellPid, cmdPid, alive, refined, knownPid, reportedPid, lookupOk, argsOk, wrapperOk, treeChild
vars == <<shellPid, cmdPid, alive, refined, knownPid, reportedPid, lookupOk, argsOk, wrapperOk, treeChild>>

\* Fixed gate: the emission waits for the psTree refinement. The Unguarded
\* variant cfg overrides this operator to FALSE and must fail the invariant.
AwaitRefinement == TRUE

\* The wrapper forked the command as a child instead of replacing itself.
Forked == cmdPid /= shellPid

Init == /\ shellPid \in {1001, 1002}
        /\ cmdPid \in {shellPid, 2001, 2002}
        /\ alive = TRUE
        /\ refined = FALSE
        /\ knownPid = shellPid
        /\ reportedPid = 0
        /\ lookupOk \in BOOLEAN
        /\ argsOk \in BOOLEAN
        /\ wrapperOk \in IF Forked THEN {TRUE} ELSE BOOLEAN
        /\ treeChild \in IF Forked THEN {cmdPid} ELSE {0, 3001}

\* The psTree lookup completes. It returns the first descendant pid or fails;
\* a psTree failure keeps the shell pid (documented fallback). When the root
\* args are unavailable the code keeps the previous refinement (the tree child
\* wins); when the args are available the pid moves only while the wrapper
\* check passed AND the tree child is the command: after a shell replacement
\* the root pid already names the command.
Refine == /\ ~refined
          /\ refined' = TRUE
          /\ knownPid' = (IF alive /\ treeChild /= 0
                             /\ RefinesToCommand(lookupOk, argsOk, wrapperOk, treeChild, cmdPid)
                             THEN treeChild
                             ELSE shellPid)
          /\ UNCHANGED <<shellPid, cmdPid, alive, reportedPid, lookupOk, argsOk, wrapperOk, treeChild>>

\* The single setActiveStream emission carrying shell_execution_started.
Report == /\ reportedPid = 0
          /\ (AwaitRefinement => refined)
          /\ reportedPid' = knownPid
          /\ UNCHANGED <<shellPid, cmdPid, alive, refined, knownPid, lookupOk, argsOk, wrapperOk, treeChild>>

\* The command process terminates.
Exit == /\ alive
        /\ alive' = FALSE
        /\ UNCHANGED <<shellPid, cmdPid, refined, knownPid, reportedPid, lookupOk, argsOk, wrapperOk, treeChild>>

Next == Refine \/ Report \/ Exit
Spec == Init /\ [][Next]_vars

TypeOK == /\ shellPid \in {1001, 1002}
          /\ cmdPid \in {shellPid, 2001, 2002}
          /\ alive \in BOOLEAN
          /\ refined \in BOOLEAN
          /\ knownPid \in {shellPid, 2001, 2002, 3001}
          /\ reportedPid \in {0, 1001, 1002, 2001, 2002, 3001}
          /\ lookupOk \in BOOLEAN
          /\ argsOk \in BOOLEAN
          /\ wrapperOk \in BOOLEAN
          /\ treeChild \in {0, cmdPid, 3001}

\* A successful lookup on a live forked command refines to the command pid.
SuccessfulRefinementFindsCommand ==
    (refined /\ lookupOk /\ Forked /\ alive) => knownPid = cmdPid

\* A failed psTree lookup keeps the shell pid (the documented fallback).
FailedLookupKeepsShellPid == (refined /\ ~lookupOk) => knownPid = shellPid

\* With the root args unavailable the code keeps the previous refinement: the
\* tree child wins whenever psTree found one (PR 2838 round 2, tla line 59).
ArgsFailureKeepsPreviousRefinement ==
    (refined /\ lookupOk /\ ~argsOk /\ treeChild /= 0 /\ alive) => knownPid = treeChild

\* A reported pid names the live command, apart from the two documented
\* fallbacks (psTree failure; root-args lookup unavailable).
ReportedPidMatchesCommand ==
    reportedPid = 0 \/ ~alive \/ reportedPid = cmdPid
        \/ (refined /\ ~lookupOk) \/ (refined /\ ~argsOk)

====
