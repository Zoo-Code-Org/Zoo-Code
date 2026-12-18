---- MODULE CommandSpawnCwd ----
\* Source: the workspace cwd and the resolved execa shell (utils/shell.ts).
\* Sink: the execa spawn options and the wrapped output stream in
\* ExecaTerminalProcess.run. The notice line is pushed before the raw stream.
\* Failure: a command in a workspace on a UNC path starts cmd.exe in that path.
\* cmd.exe then prints a UNC error and runs the command in the Windows directory.
\* Failure 2: the fallback directory is itself UNC (a UNC TEMP). cmd.exe drops
\* it too, and the notice names a directory the command never runs in.
\* Invariant CmdNeverStartsInUnc: under cmd.exe the spawn cwd is not a UNC path.
\* Invariant FallbackOutputAfterNotice: the first command output of a fallback
\* spawn follows a notice that names the effective directory.
\* The shell value "cmd" implies Windows; a UNC cwd is only a limit for cmd.exe there.
\* PowerShell, wsl.exe, and POSIX shells accept a UNC cwd, so "other" needs no guard.
\* Guard models the guard decision; Guard = FALSE models the pre-fix pass-through.
\* TmpChecked models the fallback check; TmpChecked = FALSE models the trust of
\* a UNC temp directory as the fallback.
\* Announce models the notice emission; Announce = FALSE models a silent fallback.
\* Spawn decides the spawn cwd once. EmitNotice and FirstOutput are distinct
\* stream events. The notice push is synchronous with the spawn decision (no
\* await between), so when a notice is due, FirstOutput waits for EmitNotice.
\* The workspace cwd kind, the shell, and the temp kind are input oracles.
\* No path parser is copied.
\* Expectation: the base config passes both invariants. GuardOff fails
\* CmdNeverStartsInUnc. SilentFallback fails FallbackOutputAfterNotice while
\* CmdNeverStartsInUnc still holds. FallbackUnc fails CmdNeverStartsInUnc on
\* the fallbackUnc spawn state that names the UNC temp as the fallback dir.
\* spawnCwd = "none" models "no spawn yet"; the Spawn event decides once.
\* Result: the base config holds both invariants over 26 distinct states.
\* GuardOff fails CmdNeverStartsInUnc over 9 states. SilentFallback fails
\* FallbackOutputAfterNotice over 17 states. FallbackUnc fails
\* CmdNeverStartsInUnc over 9 states. Counts seen on 2026-12-04.
\* Replay: ExecaTerminalProcess.uncCwd.spec.ts fails the guarded cases on the
\* pre-fix code and passes them after the fix (shell.spawnCwd.spec.ts pins the table).
\* Cost: TLC runs in under 5 seconds per config. Agent time is not measured.
\* Review ratchet (PR #2832 round 1): 2 covered, 2 added, 0 gap.
\* added: EmitNotice and FirstOutput as distinct events plus the announced
\* directory recorded at the sink (thread discussion_r4799464628).
\* added: tmpKind input and the fallbackUnc spawn state (thread
\* discussion_r4799464673).
\* covered: the bare cmd.exe shell name (discussion_r4799464649) and the
\* notice-before-output test order (discussion_r4799464639): the shell is an
\* input oracle and the event order is the modeled one.
EXTENDS Naturals

CONSTANTS Guard, Announce, TmpChecked

VARIABLES cwdKind, shell, tmpKind, spawnCwd, notified, announcedDir, outputSeen

vars == <<cwdKind, shell, tmpKind, spawnCwd, notified, announcedDir, outputSeen>>

Init == /\ cwdKind \in {"unc", "drive"}
        /\ shell \in {"cmd", "other"}
        /\ tmpKind \in {"local", "unc"}
        /\ spawnCwd = "none"
        /\ notified = FALSE
        /\ announcedDir = "none"
        /\ outputSeen = FALSE

Spawn == /\ spawnCwd' = IF ~(Guard /\ shell = "cmd" /\ cwdKind = "unc")
                        THEN "workspace"
                        ELSE IF tmpKind = "unc" /\ ~TmpChecked
                                THEN "fallbackUnc"
                                ELSE "fallback"
         /\ UNCHANGED <<cwdKind, shell, tmpKind, notified, announcedDir, outputSeen>>

\* The caller pushes the notice line into the wrapped stream. The announced
\* directory is recorded at the sink, so a wrong directory is visible.
EmitNotice == /\ spawnCwd \in {"fallback", "fallbackUnc"}
              /\ Announce
              /\ ~notified
              /\ notified' = TRUE
              /\ announcedDir' = IF spawnCwd = "fallback" THEN "effectiveDir" ELSE "uncTmp"
              /\ UNCHANGED <<cwdKind, shell, tmpKind, spawnCwd, outputSeen>>

\* The first command output event. When a notice is due it waits for the
\* notice: the notice push is synchronous in run(), before any await.
FirstOutput == /\ spawnCwd # "none"
               /\ (spawnCwd = "workspace" \/ ~Announce \/ notified)
               /\ outputSeen' = TRUE
               /\ UNCHANGED <<cwdKind, shell, tmpKind, spawnCwd, notified, announcedDir>>

Next == Spawn \/ EmitNotice \/ FirstOutput

Spec == Init /\ [][Next]_vars

CmdNeverStartsInUnc == ~(shell = "cmd" /\ cwdKind = "unc" /\ spawnCwd \in {"workspace", "fallbackUnc"})

FallbackOutputAfterNotice ==
    (outputSeen /\ spawnCwd = "fallback") => (notified /\ announcedDir = "effectiveDir")

TypeOK == /\ cwdKind \in {"unc", "drive"}
          /\ shell \in {"cmd", "other"}
          /\ tmpKind \in {"local", "unc"}
          /\ spawnCwd \in {"none", "workspace", "fallback", "fallbackUnc"}
          /\ notified \in BOOLEAN
          /\ announcedDir \in {"none", "effectiveDir", "uncTmp"}
          /\ outputSeen \in BOOLEAN
=============================================================================
