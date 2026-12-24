---- MODULE ShellSpawnValidation ----
\* Models the inline terminal's shell resolution for the execa spawn:
\* BaseTerminal.getExecaShellPath() and the spawn site in
\* ExecaTerminalProcess.run (src/integrations/terminal/ExecaTerminalProcess.ts).
\* Source: the execaShellPath setting, applied by webviewMessageHandler
\* ("execaShellPath" -> BaseTerminal.setExecaShellPath).
\* Sink: the execa({ shell: ... }) call in ExecaTerminalProcess.run.
\* Failure: the inline terminal spawns whatever path the shell setting
\* contains with no allowlist validation, so a bad setting fails as an
\* opaque spawn error (issue #1743).
\* Invariant 1: SpawnShellIsValidated. The executable handed to execa is a
\* validated shell: an allowlisted path or the platform-safe fallback.
\* Invariant 2: AllowlistedSettingSpawnsVerbatim. A setting value the
\* allowlist accepts reaches execa unchanged, so the fix cannot over-block.
\* Expected before the run: the fixed read satisfies both invariants; the
\* NoSpawnGate sabotage (the pre-fix `setting || getShell()` read) fails
\* SpawnShellIsValidated; the IgnoreSetting sabotage (the spawn ignores the
\* setting) fails AllowlistedSettingSpawnsVerbatim.
\* Result: base cfg passes in 24 distinct states (12 initial, one Spawn
\* step each). NoSpawnGate.cfg fails SpawnShellIsValidated on configured
\* custom paths. IgnoreSetting.cfg fails AllowlistedSettingSpawnsVerbatim
\* on allowlisted configured paths. Counts reproduced after the PR 2872
\* round-1 subscript fix: 24 pass, NoSpawnGate 16, IgnoreSetting 13.
\* Cost: TLC runs in under 1 second per cfg.
\* Not modeled: the empty-string setting (the code reads it as unset at both
\* the spawn-site || and getShell step 2), the detection order inside
\* getShell (VS Code profile, userInfo, env - it is an oracle), and the
\* shell reported to the system prompt (PR 1682, out of issue scope).
\* Review (PR 2872 round 1): 0 covered, 2 added, 0 gap. Added: the Spec
\* stuttering subscript now names every state variable (thread
\* 4814011827); the real-code property test covers accepted, rejected,
\* and unset settings (thread 4814011830).

CONSTANT UserShells   \* every string the setting can carry: listed, custom, bad
CONSTANT Allowed      \* the validated shells: the model of SHELL_ALLOWLIST
CONSTANT Detected     \* shells machine detection can resolve (profile, env)
CONSTANT Fallback     \* getSafeFallbackShell(); the cfg keeps it in Allowed
CONSTANT Sink(_, _)   \* the spawn-site read; each cfg binds it

VARIABLES configured   \* the raw execaShellPath setting value, or "unset"
VARIABLES detected     \* what machine detection resolves when unset
VARIABLES spawnedShell \* the shell value the sink handed to execa; "none" before

Init ==
    /\ configured \in UserShells \cup {"unset"}
    /\ detected \in Detected \cup {"unset"}
    /\ spawnedShell = "none"

\* The allowlist gate (shell.ts isShellAllowed + getSafeFallbackShell).
Gated(v) == IF v = "unset" THEN Fallback
            ELSE IF v \in Allowed THEN v
            ELSE Fallback

\* The fixed spawn-site read: getShell() prefers the setting, then gates the
\* result against the allowlist (shell.ts steps 1 and 6).
SpawnShellFor(cfg, det) == IF cfg = "unset" THEN Gated(det) ELSE Gated(cfg)

\* One spawn step covers every source value. The setting and detection do
\* not change during a spawn.
Next ==
    spawnedShell' = Sink(configured, detected)
    /\ UNCHANGED <<configured, detected>>

Spec == Init /\ [][Next]_<<configured, detected, spawnedShell>>

TypeOK ==
    /\ configured \in UserShells \cup {"unset"}
    /\ detected \in Detected \cup {"unset"}
    /\ Fallback \in Allowed
    /\ spawnedShell \in Allowed \cup UserShells \cup {"none"}

\* Safety Rule 1: execa never receives an unvalidated executable.
SpawnShellIsValidated == spawnedShell = "none" \/ spawnedShell \in Allowed

\* Safety Rule 2: an allowlisted setting is not blocked.
AllowlistedSettingSpawnsVerbatim ==
    (configured \in Allowed) => (spawnedShell = "none" \/ spawnedShell = configured)

====
