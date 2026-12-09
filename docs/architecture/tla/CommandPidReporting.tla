---- MODULE CommandPidReporting ----
\* Issue 2813. Source: ExecaTerminalProcess.run() hands a pid to
\* BaseTerminal.setActiveStream, which emits shell_execution_started.
\* Sink: ExecuteCommandTool.onShellExecutionStarted posts CommandExecutionStatus
\* with that pid to the interface (CommandExecution.tsx shows it).
\* Failure: the interface shows a pid that does not name the real command
\* process, so the user kills or inspects the wrong process. Two ways:
\* (a) the emission runs before the ps refinement, or (b) the refinement
\* replaces the root pid after the shell replaced itself with the command.
\* Invariant: ReportedPidMatchesCommand - a reported pid identifies the live
\* command process, apart from the documented lookup-failure fallback.
\* Model: execa spawns a wrapper shell whose pid is subprocess.pid (shellPid).
\* The command either replaces the shell (cmdPid = shellPid, exec) or runs as
\* its child (Forked). treeChild is the first descendant the ps tree reports
\* (0 = none): the command itself when forked, a grandchild under a replaced
\* shell otherwise. lookupOk is the psTree outcome oracle (PR 2838 thread
\* 4803237811): a failed lookup keeps the shell pid. The refinement moves the
\* pid only when the lookup succeeded and the root process still looks like
\* the spawned wrapper shell, which the model ties to treeChild = cmdPid
\* (PR 2838 thread 4803237830). Report is the one setActiveStream emission. Exit ends the
\* command. The fixed code awaits the refinement (AwaitRefinement).
\* Expect the Unguarded sabotage (emission before refinement) to fail
\* ReportedPidMatchesCommand with trace Init -> Report on a forked live
\* command. Expect the UncheckedWrapper sabotage (child selected without the
\* wrapper check) to fail ReportedPidMatchesCommand with trace
\* Init -> Refine -> Report on a replaced shell that has a grandchild.
\* Result: exactly those traces. Base holds. Vacuity probes: drop the
\* lookupOk conjunct and FailedLookupKeepsShellPid fails; force the decision
\* to FALSE and SuccessfulRefinementFindsCommand fails.
\* Cost: base 104 distinct states, Unguarded 30, UncheckedWrapper 55, under a
\* second each.
\* Null result: the fixed gate admits no other violation in this domain.
\* Review counts (PR 2838 round 2026-12-04): 1 covered, 2 added, 0 gap.
\* covered: thread 4803237825 - the first version already pins the report
\*   ordering (no emission before the refinement); the fix strengthens the
\*   unit test, not the model.
\* added: thread 4803237811 - lookupOk outcome oracle plus
\*   SuccessfulRefinementFindsCommand and FailedLookupKeepsShellPid.
\* added: thread 4803237830 - treeChild data plus the wrapper check and the
\*   UncheckedWrapper sabotage cfg.
EXTENDS Naturals
CONSTANT RefinesToCommand(_, _, _)
VARIABLES shellPid, cmdPid, alive, refined, knownPid, reportedPid, lookupOk, treeChild
vars == <<shellPid, cmdPid, alive, refined, knownPid, reportedPid, lookupOk, treeChild>>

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
        /\ treeChild \in IF Forked THEN {cmdPid} ELSE {0, 3001}

\* The psTree lookup completes. It returns the first descendant pid or fails;
\* a failure keeps the shell pid (the documented fallback). The code moves the
\* pid to the child only while the root still looks like the wrapper shell:
\* after a shell replacement the root pid already names the command.
Refine == /\ ~refined
          /\ refined' = TRUE
          /\ knownPid' = (IF alive /\ RefinesToCommand(lookupOk, treeChild, cmdPid)
                             THEN treeChild
                             ELSE shellPid)
          /\ UNCHANGED <<shellPid, cmdPid, alive, reportedPid, lookupOk, treeChild>>

\* The single setActiveStream emission carrying shell_execution_started.
Report == /\ reportedPid = 0
          /\ (AwaitRefinement => refined)
          /\ reportedPid' = knownPid
          /\ UNCHANGED <<shellPid, cmdPid, alive, refined, knownPid, lookupOk, treeChild>>

\* The command process terminates.
Exit == /\ alive
        /\ alive' = FALSE
        /\ UNCHANGED <<shellPid, cmdPid, refined, knownPid, reportedPid, lookupOk, treeChild>>

Next == Refine \/ Report \/ Exit
Spec == Init /\ [][Next]_vars

TypeOK == /\ shellPid \in {1001, 1002}
          /\ cmdPid \in {shellPid, 2001, 2002}
          /\ alive \in BOOLEAN
          /\ refined \in BOOLEAN
          /\ knownPid \in {shellPid, 2001, 2002, 3001}
          /\ reportedPid \in {0, 1001, 1002, 2001, 2002, 3001}
          /\ lookupOk \in BOOLEAN
          /\ treeChild \in {0, cmdPid, 3001}

\* A successful lookup on a live forked command refines to the command pid.
SuccessfulRefinementFindsCommand ==
    (refined /\ lookupOk /\ Forked /\ alive) => knownPid = cmdPid

\* A failed lookup keeps the shell pid (the documented fallback).
FailedLookupKeepsShellPid == (refined /\ ~lookupOk) => knownPid = shellPid

\* A reported pid names the live command, apart from the documented
\* lookup-failure fallback.
ReportedPidMatchesCommand ==
    reportedPid = 0 \/ ~alive \/ reportedPid = cmdPid \/ (refined /\ ~lookupOk)

====
