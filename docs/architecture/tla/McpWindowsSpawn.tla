---- MODULE McpWindowsSpawn ----
\* Models the Windows stdio spawn path for MCP servers:
\* src/services/mcp/McpHub.ts connectToServer -> StdioClientTransport
\* -> cross-spawn parse -> cmd.exe / CreateProcess.
\* Source: the server config a user writes (command + args).
\* Sink: the process the OS actually executes for the transport.
\* Failure: a spaced executable path together with a spaced argument or a cmd
\* metachar (&) is mis-split by cmd.exe quote rules, so the OS runs a path
\* truncated at the first space ("C:\Program") and the server never starts.
\* Failure (round 2): a config command wrapped in a quote pair leaks the
\* quotes into the OS command (cross-spawn 7.0.6 resolves the raw name with
\* which.sync, and a name carrying quote chars never resolves), so startup
\* fails where the old cmd.exe /c wrap ran the quoted path. The hub strips
\* one surrounding quote pair before the transport sees the command.
\* Invariants (each is the opposite of one failure):
\*   NoRawCmdWrap     McpHub never injects a raw cmd.exe wrapper itself. A
\*                    pre-injected cmd.exe hides the real command from the
\*                    transport classifier, which then skips its escaping.
\*   ExecutableIntact For every config the OS executor receives a line that
\*                    is full or the .ps1 association outcome - never a
\*                    first-space prefix, an &-split line, or a leaked quote.
\*   ShimKeepsShell   Commands that are not a resolved .exe/.com (.cmd/.bat
\*                    shims, bare names, .ps1 files) still route through
\*                    cmd.exe, so PATH/PATHEXT resolution keeps working
\*                    (upstream Roo-Code issue 1246).
\*   Ps1NeverClaimedExecuted  The model never claims a bare .ps1 executes.
\*                    Default Windows association opens .ps1 in an editor;
\*                    running one needs powershell.exe/pwsh or a changed
\*                    Open verb (PR 2884 round-1 finding 4819283849). The
\*                    spawn path cannot change association, so the outcome
\*                    is an oracle input, not a "works" claim.
\* The command is modeled by features, not characters: kind (exe resolves to
\* a .exe/.com; shim to a .cmd/.bat; ps1 to a .ps1; plain is cmd/cmd.exe
\* itself), spacing and metachars in the command, a surrounding quote pair
\* in the config, spacing and metachars in an arg.
\* Oracles - parser results and OS outcomes are INPUT, never reconstructed
\* (PR 2884 round-1 finding 4819283845):
\*   RawExec(_)      the SET of cmd.exe /c quote-rule outcomes admitted
\*                   for a raw line (qntm.org/cmd, cmd /? rule 2); bound
\*                   per cfg. SpawnStep chooses exec nondeterministically
\*                   from the set, so TLC explores EVERY oracle-admitted
\*                   outcome; the spec never re-derives the parse.
\*   Ps1ShellExec    the outcome for a bare .ps1 after cmd.exe receives an
\*                   intact line (file association); "not-executed" default.
\*   StripQuotes     whether the hub strips a surrounding quote pair from
\*                   the command first (TRUE in the fixed code; FALSE
\*                   reproduces the round-1 quote leak).
\* Exec tokens: full, truncated (first-space re-split), meta-split
\* (& separated), not-found (quotes leaked into the name), not-executed
\* (.ps1 association).
\* Variants are in McpWindowsSpawnMC.tla. RawWrap is the old McpHub wrap.
\* RawWrapTruncate is the faithful old-code truncation (spaced exe + spaced
\* arg under the injected cmd.exe). NoEscape is a sink without the
\* cross-spawn classifier (raw /c line). AllDirect spawns everything
\* directly (the "just remove the wrapper" fix). QuoteLeak passes the
\* config quotes through (the round-1 code). Ps1Runs claims a bare .ps1
\* executes (the round-1 header claim).
\* Run: PATH=<jre>/bin:$PATH TLA_JAR=<jar> ./check.sh McpWindowsSpawn
\* Expect: base passes. RawWrap fails NoRawCmdWrap. RawWrapTruncate fails
\* ExecutableIntact. NoEscape fails ExecutableIntact. AllDirect fails
\* ShimKeepsShell. QuoteLeak fails ExecutableIntact. Ps1Runs fails
\* Ps1NeverClaimedExecuted.
\* Result (round 4, flat universe): base passes 256 states with
\* TruncatedExcluded added; 8 cfgs total - every variant fails exactly its
\* named invariant (AllDirect ShimKeepsShell, NoEscape ExecutableIntact,
\* Ps1Runs Ps1NeverClaimedExecuted, QuoteLeak ExecutableIntact, RawWrap
\* NoRawCmdWrap at Init, RawWrapTruncate ExecutableIntact, TruncateWitness
\* TruncatedExcluded via exec = "truncated" on the case-B shape). Rounds
\* 2-3 (deterministic, then shape-keyed sets) showed identical polarity;
\* RED on the unfixed model: with the round-1 ps1 claim the base cfg
\* fails Ps1NeverClaimedExecuted.
\* Replay: the truncated trace is issue 2438 repro B/C; the quote-leak
\* trace is the PR 2884 round-1 additional comment (McpHub.ts 786),
\* confirmed against the installed cross-spawn 7.0.6 parse/escape source;
\* the McpHub.spec.ts Windows stdio suite is red on the old code for the
\* quoted row.
\* Findings: null result on the fixed model - the sink classifier holds for
\* the whole admitted domain. The accident case (spaced exe, space-free
\* unquoted args) stays intact under the old wrap too, as the issue says.
\* Not modeled: env resolution, arg metachar injection (args are a separate
\* failure class), non-Windows platforms (cross-spawn parse is a no-op
\* there), OS file-association tables (Ps1ShellExec is an oracle input).
\* Cost: TLC under 1 second per cfg (round-1 base: 192 distinct states).
\* Agent time not measured.
\* Ratchet: 2 covered / 4 added / 1 gap. Round 1 pre-ship finding: the
\* added ExecCmdRules treatment of a directly spawned INJECTED-CMD (see
\* git history for the round-1 header). Round 2 (PR 2884 r1, 2026-12-07):
\*   added  4819283845 - parser results are oracle inputs (RawExec),
\*   added  4819283849 - ps1 domain rule + Ps1NeverClaimedExecuted,
\*   added  r1 additional comment (McpHub.ts 786) - StripQuotes rule and
\*          the ExecutableIntact quote exception deleted,
\*   gap    4819283854 - test-harness timeout hygiene has no spawn-contract
\*          surface to model (vitest fixture lifecycle, not the transport),
\*   covered 4819283857 - '&' path is the cmdMeta feature,
\*   covered 4819283860 - spaced argument is the argSpace feature.
\* Round 3 (CodeRabbit re-flag 4832045484 on a49edd47b5 + 4832147407):
\*   added  re-flag - raw outcomes are admitted SETS (RawPossible);
\*          SpawnStep picks exec' from the set and TLC explores every
\*          oracle-admitted outcome. Base still passes (the fixed path
\*          never consults the raw oracle); every sabotage cfg still
\*          fails its named invariant through an admitted exploration.
\*   added  4832147407 - RawWrapTruncate confined to the truncation
\*          inputs (StripQuotes = TRUE) so its FAILURE cannot come from
\*          a non-truncation violation; the quote leak has its own cfg.
\* Round 4 (re-flag 4832523771 + witness refinement 4832598917):
\*   added  second re-flag - the admission itself lost its feature
\*          conditions: RawOutcomes is a flat universe CONSTANT
\*          ({"full", "truncated", "meta-split"}), bound per cfg; the
\*          scenario comes from the cfg (Hub/Sink/StripQuotes/CONSTRAINT),
\*          never from shape-keyed rules. NEW invariant TruncatedExcluded
\*          in the BASE cfg (the fixed path never yields truncated);
\*          TruncateWitness.cfg violates it on the case-B shape with
\*          TypeOK removed so a bogus token cannot substitute.
\*   (Counts unchanged: still added, same finding thread.)

EXTENDS Naturals

CONSTANTS Hub(_)          \* the McpHub-side wrap decision
CONSTANTS Sink(_, _)      \* the transport-side spawn decision (cross-spawn)
CONSTANTS Exec(_, _, _)   \* the SET of possible OS/cmd.exe results for a spawn shape
CONSTANTS RawOutcomes     \* ORACLE: universe of admitted cmd.exe /c raw-line outcomes
CONSTANTS Ps1ShellExec    \* ORACLE: outcome for a bare .ps1 on an intact line
CONSTANTS StripQuotes     \* the hub strips a surrounding quote pair first

VARIABLES cfg, hubcmd, route, exec

\* kind: exe resolves to a .exe/.com; shim to a .cmd/.bat; ps1 to a .ps1
\* (association decides execution); plain is cmd.exe configured by the user.
Domain == [kind: {"exe", "shim", "ps1", "plain"},
           cmdSpace: BOOLEAN, cmdMeta: BOOLEAN, quoted: BOOLEAN,
           argSpace: BOOLEAN, argMeta: BOOLEAN]

Name(kind) == CASE kind = "exe" -> "USER-EXE"
              [] kind = "shim" -> "USER-SHIM"
              [] kind = "ps1" -> "USER-PS1"
              [] OTHER -> "USER-CMD"

\* The fixed hub strips ONE surrounding quote pair from the command; the
\* pre-r2 code passed the quotes through (they leak into the OS command).
Normal(c) == IF StripQuotes THEN [c EXCEPT !.quoted = FALSE] ELSE c

\* A resolve outcome: exe -> CreateProcess; shim -> shell; none -> the name
\* carries literal quotes, so no file resolves and cmd gets the line.
ResolvesTo(cmdName, c) ==
    IF cmdName = "INJECTED-CMD" THEN "exe"
    ELSE IF c.quoted THEN "none"
    ELSE IF c.kind = "exe" THEN "exe"
    ELSE IF c.kind = "shim" THEN "shim"
    ELSE IF c.kind = "ps1" THEN "shim"
    ELSE "exe"

\* Ground truth for a spawn shape: direct routes never truncate the target;
\* an escaped shell line keeps one token per argument; a raw shell line
\* carries the oracle's ADMITTED outcome set. Association speaks only on
\* an intact line. Every branch returns a SET (a singleton where the
\* outcome is certain); SpawnStep explores each element.
ExecCmdRules(spawn, cmdName, c) ==
    \* A direct spawn keeps the target intact, EXCEPT when the target IS the
    \* injected cmd.exe: a directly spawned shell still applies its own quote
    \* rules to the raw /c line it receives.
    IF spawn.route = "direct" THEN
        IF cmdName = "INJECTED-CMD" THEN RawOutcomes
        ELSE {"full"}
    ELSE IF spawn.escaped = "escaped" THEN
        IF c.quoted THEN {"not-found"}
        ELSE IF c.kind = "ps1" THEN {Ps1ShellExec}
        ELSE {"full"}
    ELSE IF c.quoted THEN {"not-found"}
    ELSE
        \* Map EVERY admitted raw outcome through the association rule; the
        \* spec does not choose which one occurs - TLC explores them all.
        { IF r = "full" /\ c.kind = "ps1" THEN Ps1ShellExec ELSE r
          : r \in RawOutcomes }

TypeOK == /\ cfg \in Domain
          /\ hubcmd \in {"USER-EXE", "USER-SHIM", "USER-PS1", "USER-CMD", "INJECTED-CMD"}
          /\ route \in {"unset", "direct", "shell"}
          /\ exec \in {"unset", "full", "truncated", "meta-split", "not-found", "not-executed"}

Init == /\ cfg \in Domain
        /\ hubcmd = Hub(cfg)
        /\ route = "unset"
        /\ exec = "unset"

\* The oracle speaks in sets: exec' is chosen nondeterministically from
\* the admitted outcomes and TLC explores every element. The
\* nondeterminism is confined to exec, so TypeOK (which already admits
\* every exec token), Init and the Next/UNCHANGED frames need no change.
SpawnStep == LET t == Normal(cfg)
             IN (/\ route' = Sink(hubcmd, t).route
                 /\ exec' \in Exec(Sink(hubcmd, t), hubcmd, t)
                 /\ UNCHANGED <<cfg, hubcmd>>)

Next == SpawnStep \/ UNCHANGED <<cfg, hubcmd, route, exec>>

Spec == Init /\ [][Next]_<<cfg, hubcmd, route, exec>>

\* McpHub passes the configured command through unchanged.
NoRawCmdWrap == hubcmd = Name(cfg.kind)

\* The OS executor receives an intact line for every config: the round-2
\* quote exception is deleted - a leaked quote is a startup failure too.
ExecutableIntact ==
    route = "unset" \/ (exec # "truncated" /\ exec # "meta-split" /\ exec # "not-found")

\* Non-exe commands keep the cmd.exe route (PATH/PATHEXT resolution).
ShimKeepsShell ==
    route = "unset" \/ (cfg.kind # "shim" /\ cfg.kind # "ps1") \/ route = "shell"

\* The model never claims a bare .ps1 executes (association is outside the
\* spawn path's control).
Ps1NeverClaimedExecuted == cfg.kind # "ps1" \/ exec # "full"

\* On the fixed path no raw line is ever taken, so no exploration can
\* produce a truncated outcome (the witness cfg violates it on the
\* old-wrap trace to prove the truncated element really fires).
TruncatedExcluded == exec # "truncated"

====
