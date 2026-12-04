---- MODULE CommandSpawnCwd ----
\* Source: the workspace cwd and the resolved execa shell (utils/shell.ts).
\* Sink: the execa spawn options in ExecaTerminalProcess.run.
\* Failure: a command in a workspace on a UNC path starts cmd.exe in that path.
\* cmd.exe then prints a UNC error and runs the command in the Windows directory.
\* Invariant CmdNeverStartsInUnc: under cmd.exe the spawn cwd is not the UNC workspace.
\* Invariant FallbackIsAnnounced: a spawn outside the workspace names the effective directory.
\* The shell value "cmd" implies Windows; a UNC cwd is only a limit for cmd.exe there.
\* PowerShell, wsl.exe, and POSIX shells accept a UNC cwd, so "other" needs no guard.
\* Guard models the fix; Guard = FALSE models the pre-fix pass-through.
\* Announce models the notice; Announce = FALSE models a silent fallback.
\* The workspace cwd kind and the resolved shell are input oracles. No path parser is copied.
\* Expectation: the base config passes both invariants. GuardOff fails CmdNeverStartsInUnc.
\* SilentFallback fails FallbackIsAnnounced while CmdNeverStartsInUnc still holds.
\* spawnCwd = "none" models "no spawn yet"; the Spawn event decides once.
\* Result: the base config holds both invariants over 8 states. Both sabotage configs
\* fail their named invariant over 5 states. Simplified: announced is now the
\* derived operator Announced, so the model lost one variable with the same verdicts.
\* Replay: ExecaTerminalProcess.uncCwd.spec.ts fails the two guarded cases on the
\* pre-fix code and passes them after the fix (shell.spawnCwd.spec.ts pins the table).
\* Cost: TLC runs in under 5 seconds per config. Agent time is not measured.
\* Review: 0 covered, 0 added, 0 gap. First version, written before the code fix.
EXTENDS Naturals

CONSTANTS Guard, Announce

VARIABLES cwdKind, shell, spawnCwd

vars == <<cwdKind, shell, spawnCwd>>

Init == /\ cwdKind \in {"unc", "drive"}
        /\ shell \in {"cmd", "other"}
        /\ spawnCwd = "none"

Spawn == /\ spawnCwd' = IF Guard /\ shell = "cmd" /\ cwdKind = "unc" THEN "fallback" ELSE "workspace"
        /\ UNCHANGED <<cwdKind, shell>>

Spec == Init /\ [][Spawn]_vars

\* The notice exists exactly when a fallback spawn happened under the fix.
Announced == spawnCwd = "fallback" /\ Announce

CmdNeverStartsInUnc == ~(shell = "cmd" /\ cwdKind = "unc" /\ spawnCwd = "workspace")

FallbackIsAnnounced == (spawnCwd = "fallback") => Announced

TypeOK == /\ cwdKind \in {"unc", "drive"}
          /\ shell \in {"cmd", "other"}
          /\ spawnCwd \in {"none", "workspace", "fallback"}
=============================================================================
