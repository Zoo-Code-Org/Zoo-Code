---- MODULE CommandPidReporting ----
\* Issue 2813. Source: ExecaTerminalProcess.run() hands a pid to
\* BaseTerminal.setActiveStream, which emits shell_execution_started.
\* Sink: ExecuteCommandTool.onShellExecutionStarted posts CommandExecutionStatus
\* with that pid to the interface (CommandExecution.tsx shows it).
\* Failure: the interface shows the wrapper shell pid while the real command
\* runs under its own pid, so the user kills or inspects the wrong process.
\* Invariant: ReportedPidMatchesCommand - a reported pid identifies the live
\* command process.
\* Model: execa spawns a wrapper shell whose pid is subprocess.pid (shellPid).
\* The command either replaces the shell (cmdPid = shellPid, exec optimization)
\* or runs as its child (Forked). The psTree lookup refines the pid at about
\* 100 ms (Refine); it finds a child only while the command is alive. Report is
\* the one setActiveStream emission. Exit ends the command. The fixed code
\* awaits the refinement before the emission (AwaitRefinement).
\* Expect the Unguarded sabotage (emission before refinement) to fail
\* ReportedPidMatchesCommand with trace Init -> Report on a forked live command.
\* Result: exactly that trace. State 2 reports shellPid 1001 for a live command
\* with cmdPid 2001 - the 2813 mechanism on the model. Base holds.
\* Cost: base 44 distinct states, Unguarded 11, under a second each.
\* Null result: the fixed gate admits no other violation in this domain.
\* Review counts: 0 covered, 0 added, 0 gap (first version).
EXTENDS Naturals
VARIABLES shellPid, cmdPid, alive, refined, knownPid, reportedPid
vars == <<shellPid, cmdPid, alive, refined, knownPid, reportedPid>>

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

\* The psTree lookup completes. It learns the child pid only when the command
\* is alive and forked; otherwise this.pid keeps the shell pid.
Refine == /\ ~refined
          /\ refined' = TRUE
          /\ knownPid' = IF Forked /\ alive THEN cmdPid ELSE shellPid
          /\ UNCHANGED <<shellPid, cmdPid, alive, reportedPid>>

\* The single setActiveStream emission carrying shell_execution_started.
Report == /\ reportedPid = 0
          /\ (AwaitRefinement => refined)
          /\ reportedPid' = knownPid
          /\ UNCHANGED <<shellPid, cmdPid, alive, refined, knownPid>>

\* The command process terminates.
Exit == /\ alive
        /\ alive' = FALSE
        /\ UNCHANGED <<shellPid, cmdPid, refined, knownPid, reportedPid>>

Next == Refine \/ Report \/ Exit
Spec == Init /\ [][Next]_vars

TypeOK == /\ shellPid \in {1001, 1002}
          /\ cmdPid \in {shellPid, 2001, 2002}
          /\ alive \in BOOLEAN
          /\ refined \in BOOLEAN
          /\ knownPid \in {shellPid, 2001, 2002}
          /\ reportedPid \in {0, 1001, 1002, 2001, 2002}

ReportedPidMatchesCommand == reportedPid = 0 \/ ~alive \/ reportedPid = cmdPid

====
