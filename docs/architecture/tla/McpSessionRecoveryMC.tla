---- MODULE McpSessionRecoveryMC ----
\* Model-checking settings for McpSessionRecovery: the sabotage variants and
\* the exploration cap. The contract stays in McpSessionRecovery.
EXTENDS McpSessionRecovery

\* Exploration cap: keeps the loop sabotage's state graph finite. Every cfg
\* passes it as a CONSTRAINT; the fixed design never reaches it.
Bounded == /\ \A c \in Callers : rebuildCount[c] <= 2
           /\ flights <= 2

\* Gate sabotage: a guard is removed (one cfg per removed guard).
GateOpen(c) == TRUE
FlightOpen == TRUE

\* Sabotage: recovery deletes the stored OAuth data.
OAuthDeleted == FALSE

\* Sabotage: a retry that 404s again re-enters recovery (loop).
RetryLooping(c) ==
  /\ cstate[c] = "retrying"
  /\ cstate' = [cstate EXCEPT ![c] =
        IF sessionOnServer THEN "done" ELSE "errored404"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount, flights, oauthData, unsessioned, projectShadow, pinned, pendingResult, disposed, entryUsable, webviewConnecting, misdirected, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

\* Sabotage: Rebuilt ignores the endpoint (the pre-fix model behavior).
RebuiltUplinkIgnored ==
  /\ flights > 0
  /\ entryUsable
  /\ ~disposed
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

\* Sabotage: the retry dispatches on the OAuth-pending replacement.
RebuiltOAuthPendingDispatch ==
  /\ flights > 0
  /\ entryUsable
  /\ ~disposed
  /\ csession' = FALSE
  /\ sessionOnServer' = FALSE
  /\ flights' = 0
  /\ pendingResult' = TRUE
  /\ pendingDispatch' = [cl \in Callers |->
      IF cstate[cl] \in {"recovering", "errored404"} THEN TRUE ELSE FALSE]
  /\ webviewConnecting' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] \in {"recovering", "errored404"} -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned,
                 projectShadow, pinned, misdirected, disposed, entryUsable,
                 staleRebuild, rebuiltAfterDispose>>

\* Sabotage: the rebuild completes without the terminal webview notification.
RebuiltNoFinalNotify ==
  /\ flights > 0
  /\ endpointUp
  /\ entryUsable
  /\ ~disposed
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = TRUE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

\* Sabotage: the freshness recheck is gone; the rebuild runs from a stale entry.
RebuiltStaleEntry ==
  /\ flights > 0
  /\ endpointUp
  /\ ~disposed
  /\ staleRebuild' = TRUE
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, rebuiltAfterDispose, pendingDispatch>>

\* Sabotage: the retry lookup resolves by name (project servers win).
RetryNameLookup(c) ==
  /\ cstate[c] = "retrying"
  /\ misdirected' = [misdirected EXCEPT ![c] = projectShadow /\ pinned[c] = "global"]
  /\ cstate' = [cstate EXCEPT ![c] =
        IF sessionOnServer THEN "done" ELSE "failed"]
  /\ UNCHANGED <<endpointUp, sessionOnServer, csession, carried, rebuildCount, flights, oauthData, unsessioned, projectShadow, pinned, pendingResult, disposed, entryUsable, webviewConnecting, staleRebuild, rebuiltAfterDispose, pendingDispatch>>

\* Sabotage: registration still happens after a dispose.
RebuiltAfterDispose ==
  /\ flights > 0
  /\ endpointUp
  /\ entryUsable
  /\ rebuiltAfterDispose' = TRUE
  /\ csession' = TRUE
  /\ sessionOnServer' = TRUE
  /\ flights' = 0
  /\ pendingResult' = FALSE
  /\ webviewConnecting' = FALSE
  /\ cstate' = [cl \in Callers |->
      CASE cstate[cl] = "recovering" -> "retrying"
        [] cstate[cl] = "errored404" /\ carried[cl] -> "retrying"
        [] OTHER -> cstate[cl]]
  /\ UNCHANGED <<endpointUp, carried, rebuildCount, oauthData, unsessioned, projectShadow, pinned, misdirected, disposed, entryUsable, staleRebuild, pendingDispatch>>

====
