---- MODULE McpSettingsDefaultWriteMC ----
\* Fixed and sabotage bindings for the manual gate.
EXTENDS McpSettingsDefaultWrite

\* The fixed code decides the content from the locked read after recovery,
\* and commits only after a recovery pass that ended well.
FixedCommitRule(c, p) == IF c = "none" THEN "defaults" ELSE c
FixedCommitAllowed(r) == r = "ok"

\* The defect: the write ignores the locked read and writes defaults because
\* the probe said absent. This is the current handler without a merge.
BlindDefaults(c, p) == "defaults"

\* An over-fix: the writer never creates the default file.
NeverDefaults(c, p) == c

\* A regression: the writer commits after a failed recovery pass.
AlwaysAllowed(r) == TRUE
====
