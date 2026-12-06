---- MODULE McpWindowsSpawnMC ----
\* Model-checking settings for McpWindowsSpawn. Each Hub*/Sink* operator is
\* one variant a cfg can bind via CONSTANTS overrides.
EXTENDS McpWindowsSpawn

\* The fixed hub: pass the configured command through unchanged.
HubFixed(cmd) == Name(cmd.kind)

\* The old hub (code before this fix): wrap every command that is not
\* already cmd/cmd.exe into an unescaped cmd.exe /c line.
HubRaw(cmd) == IF cmd.kind = "plain" THEN "USER-CMD" ELSE "INJECTED-CMD"

\* The real sink: cross-spawn parseNonShell (SDK StdioClientTransport spawns
\* through it). A resolved .exe/.com spawns directly; everything else routes
\* through cmd.exe as one escaped /d /s /c line with verbatim arguments.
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
