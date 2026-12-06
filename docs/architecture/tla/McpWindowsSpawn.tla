---- MODULE McpWindowsSpawn ----
\* Models the Windows stdio spawn path for MCP servers:
\* src/services/mcp/McpHub.ts connectToServer -> StdioClientTransport
\* -> cross-spawn parse -> cmd.exe / CreateProcess.
\* Source: the server config a user writes (command + args).
\* Sink: the process the OS actually executes for the transport.
\* Failure: a spaced executable path together with a spaced argument or a cmd
\* metachar (&) is mis-split by cmd.exe quote rules, so the OS runs a path
\* truncated at the first space ("C:\Program") and the server never starts.
\* Invariants (each is the opposite of one failure):
\*   NoRawCmdWrap     McpHub never injects a raw cmd.exe wrapper itself. A
\*                    pre-injected cmd.exe hides the real command from the
\*                    transport classifier, which then skips its escaping.
\*   ExecutableIntact For every unquoted config the OS executes the FULL
\*                    configured executable, never a first-space prefix.
\*   ShimKeepsShell   Commands that are not a resolved .exe/.com still route
\*                    through cmd.exe, so PATH/PATHEXT resolution and .ps1
\*                    shims keep working (upstream Roo-Code issue 1246).
\* The command is modeled by features, not characters: kind (exe resolves to
\* a .exe/.com; shim resolves to a .cmd/.ps1/.bat or falls to the shell;
\* plain is a user config of cmd/cmd.exe itself), spacing and metachars in
\* the command, user-quoting in the config, spacing and metachars in an arg.
\* Exec tokens are symbolic: full, truncated (first-space re-split),
\* meta-split (& separated), not-found (quoted names stay unresolved).
\* Variants are in McpWindowsSpawnMC.tla. RawWrap is the old McpHub wrap.
\* RawWrapTruncate is the faithful old-code truncation (spaced exe + spaced
\* arg under the injected cmd.exe). NoEscape is a sink without the
\* cross-spawn classifier (raw /c line). AllDirect spawns everything
\* directly (the "just remove the wrapper" fix).
\* Run: PATH=<jre>/bin:$PATH TLA_JAR=<jar> ./check.sh McpWindowsSpawn
\* Expect: base passes. RawWrap fails NoRawCmdWrap. RawWrapTruncate fails
\* ExecutableIntact. NoEscape fails ExecutableIntact. AllDirect fails
\* ShimKeepsShell.
\* Result: base passes in 192 distinct states (twice, identical). RawWrap
\* fails NoRawCmdWrap at Init on any non-plain cfg (hubcmd=INJECTED-CMD).
\* RawWrapTruncate fails ExecutableIntact at the spawn step: the direct
\* target IS cmd.exe, so its /c line follows ExecRawLine and kind=exe with a
\* spaced command plus a spaced or metachar argument executes truncated
\* (issue 2438 cases B and C, reproduced faithfully). NoEscape fails
\* ExecutableIntact for kind=shim, cmdMeta, unspaced, unquoted: route=shell,
\* exec=meta-split (issue case C shape); a resolved exe stays direct there.
\* AllDirect fails ShimKeepsShell on any unquoted shim. Verdicts and
\* attribution read from per-cfg TLC runs (violated-invariant lines).
\* Replay: the truncated trace is issue 2438 repro B/C; McpHub.spec.ts
\* Windows command wrapping suite is red on the old code for the same cfgs.
\* Findings: null result on the fixed model - the sink classifier holds for
\* the whole admitted domain. The accident case (spaced exe, space-free
\* unquoted args) stays intact under the old wrap too, as the issue says.
\* Not modeled: env resolution, arg metachar injection (args are a separate
\* failure class), non-Windows platforms (cross-spawn parse is a no-op there).
\* Cost: TLC under 1 second per cfg. Agent time not measured.
\* Ratchet: 0 covered / 1 added / 0 gap. The added invariant work (pre-ship
\* CR-dry-run finding, 2026-12-06): ExecCmdRules now treats a directly
\* spawned INJECTED-CMD as a shell (its raw /c line follows ExecRawLine), so
\* the faithful old-code binding reproduces the 2438 truncation in
\* McpWindowsSpawn.RawWrapTruncate.cfg instead of only via the synthetic
\* SinkRawLine.

EXTENDS Naturals

CONSTANTS Hub(_)          \* the McpHub-side wrap decision
CONSTANTS Sink(_, _)      \* the transport-side spawn decision (cross-spawn)
CONSTANTS Exec(_, _, _)   \* the OS/cmd.exe result for a spawn shape

VARIABLES cfg, hubcmd, route, exec

\* kind: exe resolves to a .exe/.com; shim resolves to a .cmd/.ps1 or the
\* shell; plain is cmd.exe configured by the user itself.
Domain == [kind: {"exe", "shim", "plain"},
           cmdSpace: BOOLEAN, cmdMeta: BOOLEAN, quoted: BOOLEAN,
           argSpace: BOOLEAN, argMeta: BOOLEAN]

Name(kind) == CASE kind = "exe" -> "USER-EXE"
              [] kind = "shim" -> "USER-SHIM"
              [] OTHER -> "USER-CMD"

\* A resolve outcome: exe -> CreateProcess; shim -> shell; none -> the name
\* carries literal quotes, so no file resolves and cmd gets the line.
ResolvesTo(cmdName, c) ==
    IF cmdName = "INJECTED-CMD" THEN "exe"
    ELSE IF c.quoted THEN "none"
    ELSE IF c.kind = "exe" THEN "exe"
    ELSE IF c.kind = "shim" THEN "shim"
    ELSE "exe"

\* The cmd.exe /c quote rules (cmd /? rule 2 + qntm.org/cmd) over a raw
\* unescaped line: libuv quotes each spaced argv element, cmd strips the
\* first and last quote unless exactly two quotes and nothing between them.
ExecRawLine(c) ==
    IF /\ ~c.cmdSpace /\ ~c.cmdMeta THEN "full"
    ELSE IF /\ c.cmdSpace /\ c.cmdMeta THEN "truncated"
    ELSE IF /\ c.cmdSpace /\ (c.argSpace \/ c.argMeta) THEN "truncated"
    ELSE IF c.cmdSpace THEN "full"
    ELSE "meta-split"

\* Ground truth for a spawn shape: direct routes never truncate the target;
\* an escaped shell line keeps one token per argument; a raw shell line goes
\* through the cmd quote rules above.
ExecCmdRules(spawn, cmdName, c) ==
    \* A direct spawn keeps the target intact, EXCEPT when the target IS the
    \* injected cmd.exe: a directly spawned shell still applies its own quote
    \* rules to the raw /c line it receives.
    IF spawn.route = "direct" THEN
        IF cmdName = "INJECTED-CMD" THEN ExecRawLine(c)
        ELSE "full"
    ELSE IF spawn.escaped = "escaped" THEN
        IF c.quoted THEN "not-found" ELSE "full"
    ELSE IF c.quoted THEN "not-found"
    ELSE ExecRawLine(c)

TypeOK == /\ cfg \in Domain
          /\ hubcmd \in {"USER-EXE", "USER-SHIM", "USER-CMD", "INJECTED-CMD"}
          /\ route \in {"unset", "direct", "shell"}
          /\ exec \in {"unset", "full", "truncated", "meta-split", "not-found"}

Init == /\ cfg \in Domain
        /\ hubcmd = Hub(cfg)
        /\ route = "unset"
        /\ exec = "unset"

SpawnStep == /\ route' = Sink(hubcmd, cfg).route
             /\ exec' = Exec(Sink(hubcmd, cfg), hubcmd, cfg)
             /\ UNCHANGED <<cfg, hubcmd>>

Next == SpawnStep \/ UNCHANGED <<cfg, hubcmd, route, exec>>

Spec == Init /\ [][Next]_<<cfg, hubcmd, route, exec>>

\* McpHub passes the configured command through unchanged.
NoRawCmdWrap == hubcmd = Name(cfg.kind)

\* The OS executes the full configured executable for every unquoted config.
ExecutableIntact == route = "unset" \/ cfg.quoted \/ exec = "full"

\* Shim commands keep the cmd.exe route (PATH/PATHEXT + .ps1 shims).
ShimKeepsShell == route = "unset" \/ cfg.kind # "shim" \/ route = "shell"

====
