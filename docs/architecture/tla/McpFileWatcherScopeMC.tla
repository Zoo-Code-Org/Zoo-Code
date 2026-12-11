---- MODULE McpFileWatcherScopeMC ----
\* Sabotage variants for McpFileWatcherScope. The contract stays in
\* McpFileWatcherScope.
EXTENDS McpFileWatcherScope

\* The pre-fix teardown: keyed by the bare server name, so a global-scoped
\* call also closes the project source's watchers. It writes BOTH records of
\* the real behavior: the scope the caller requested (global) and the sources
\* it actually closed (both).
ScopedRemoveGlobalBareKeyed ==
  /\ scope' = "global"
  /\ closedGlobal' = TRUE
  /\ closedProject' = TRUE
  /\ watchGlobal' = FALSE
  /\ watchProject' = FALSE

====
