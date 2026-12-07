---- MODULE McpWindowsSpawnMC ----
\* Model-checking settings for McpWindowsSpawn. Each Hub*/Sink* operator is
\* one variant a cfg can bind via CONSTANTS overrides; RawPossible is the
\* per-shape SET of oracle-admitted raw outcomes every cfg binds to RawExec.
EXTENDS McpWindowsSpawn

\* The fixed hub: pass the configured command through unchanged.
HubFixed(cmd) == Name(cmd.kind)

\* The old hub (code before this fix): wrap every command that is not
\* already cmd/cmd.exe into an unescaped cmd.exe /c line.
HubRaw(cmd) == IF cmd.kind = "plain" THEN "USER-CMD" ELSE "INJECTED-CMD"

\* ORACLE DATA (PR 2884 r1 finding 4819283845; re-flag on a49edd47b5):
\* per shape, the SET of cmd.exe /c quote-rule outcomes admitted for a raw
\* unescaped line (cmd /? rule 2 + qntm.org/cmd). Admitted-possibility
\* input keyed by shape - NOT a re-derivation: nothing here decides which
\* outcome occurs, and no verdict is computed from quote rules at check
\* time. SpawnStep binds exec' \in the set, so TLC explores EVERY admitted
\* element; singletons where the oracle is certain; the ambiguous spaced
\* exe + spaced/metachar arg shape admits truncated (issue 2438 repro B/C).
\* The exact issue-2438 case-B shape; McpWindowsSpawn.TruncateWitness.cfg
\* uses it to prove TLC explores the truncated element of the set.
TruncateWitness == cfg.kind = "exe" /\ cfg.cmdSpace /\ ~cfg.cmdMeta /\ cfg.argSpace /\ ~cfg.argMeta /\ ~cfg.quoted

RawPossible(c) ==
    IF /\ ~c.cmdSpace /\ ~c.cmdMeta THEN {"full"}
    ELSE IF /\ c.cmdSpace /\ c.cmdMeta THEN {"truncated"}
    ELSE IF /\ c.cmdSpace /\ (c.argSpace \/ c.argMeta) THEN {"full", "truncated"}
    ELSE IF c.cmdSpace THEN {"full"}
    ELSE {"meta-split"}

\* The real sink: cross-spawn parseNonShell (SDK StdioClientTransport spawns
\* through it). A resolved .exe/.com spawns directly; everything else
\* (.cmd/.bat shims, bare names, .ps1 files) routes through cmd.exe as one
\* escaped /d /s /c line with verbatim arguments.
SinkCrossSpawn(cmdName, c) ==
    IF ResolvesTo(cmdName, c) = "exe"
    THEN [route |-> "direct", escaped |-> "raw"]
    ELSE [route |-> "shell", escaped |-> "escaped"]

\* A sink WITHOUT the classifier: a shell line is joined raw, unescaped
\* (the resolved-exe direct branch is kept; only escaping is dropped).
SinkRawLine(cmdName, c) ==
    IF ResolvesTo(cmdName, c) = "exe"
    THEN [route |-> "direct", escaped |-> "raw"]
    ELSE [route |-> "shell", escaped |-> "raw"]

\* The "just remove the wrapper" fix: every command spawns directly, so
\* shims never reach cmd.exe.
SinkAllDirect(cmdName, c) == [route |-> "direct", escaped |-> "raw"]

====
